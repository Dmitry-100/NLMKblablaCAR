import { createLogger } from '../utils/logger.js';
const log = createLogger('bookings');

import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { authMiddleware } from '../middleware/auth.js';
import {
  UserBasic,
  TripWithDriver,
  BookingWithRelations,
  BookingWithTrip,
} from '../types/index.js';
import { notifyNewBooking, notifyBookingCancelled } from '../services/telegram.js';
import {
  BookingError,
  cancelBookingAndReleaseSeats,
  isBookingConflict,
} from '../services/booking-state.js';
import { isUpcomingTrip } from '../utils/trip-time.js';
import {
  bookFromRequestSchema,
  bookingResponseSchema,
  createBookingResponseSchema,
  createBookingSchema,
  getBookingResponseSchema,
  getMyBookingsResponseSchema,
} from '../contracts/bookings.js';

// Union type for formatBookingResponse
type BookingForFormatting = BookingWithRelations | BookingWithTrip;

const router = Router();

// ============ ROUTES ============

/**
 * POST /api/bookings
 * Забронировать место в поездке
 */
router.post('/', authMiddleware, (req, res) => createBooking(req, res));
router.post('/from-request', authMiddleware, (req, res) => createBooking(req, res, true));

async function createBooking(req: Request, res: Response, fromRequest = false) {
  const input = fromRequest
    ? bookFromRequestSchema.safeParse(req.body)
    : createBookingSchema.extend({ requestId: z.undefined() }).safeParse(req.body);
  if (!input.success) {
    return res.status(400).json({ error: input.error.errors[0].message });
  }
  const { tripId, requestId } = input.data;
  const passengerId = req.userId!;

  try {
    const { booking, response, additionalSeats } = await req.prisma.$transaction(
      async tx => {
        const trip = await tx.trip.findUnique({ where: { id: tripId } });
        if (!trip) {
          throw new BookingError(404, 'Поездка не найдена');
        }
        if (trip.status !== 'active' || !isUpcomingTrip(trip.date, trip.time)) {
          throw new BookingError(400, 'Поездка недоступна для бронирования');
        }
        if (trip.driverId === passengerId) {
          throw new BookingError(400, 'Нельзя забронировать место в своей поездке');
        }

        let requestedSeats = 1;
        if (requestId) {
          const request = await tx.passengerRequest.findUnique({
            where: { id: requestId, requesterId: passengerId },
          });
          if (!request) throw new BookingError(404, 'Заявка не найдена');
          if (request.status !== 'pending') {
            throw new BookingError(409, 'Заявка уже обработана');
          }
          if (trip.fromCity !== request.fromCity || trip.toCity !== request.toCity) {
            throw new BookingError(400, 'Маршрут поездки не совпадает с заявкой');
          }
          if (trip.date < request.dateFrom || trip.date > request.dateTo) {
            throw new BookingError(400, 'Дата поездки не входит в диапазон заявки');
          }
          const linkedRequest = await tx.passengerRequest.findFirst({
            where: { requesterId: passengerId, linkedTripId: tripId, status: 'fulfilled' },
            select: { id: true },
          });
          if (linkedRequest) {
            throw new BookingError(409, 'Поездка уже связана с другой вашей заявкой');
          }
          requestedSeats = request.passengersCount;
        }

        const byPassengerAndTrip = { tripId_passengerId: { tripId, passengerId } };
        const existingBooking = await tx.booking.findUnique({ where: byPassengerAndTrip });
        if (
          existingBooking &&
          existingBooking.status !== 'cancelled' &&
          (!requestId || existingBooking.status !== 'confirmed')
        ) {
          throw new BookingError(409, 'У вас уже есть бронь в этой поездке');
        }
        const alreadyBooked =
          existingBooking?.status === 'confirmed' ? existingBooking.seatsCount : 0;
        const additionalSeats = Math.max(0, requestedSeats - alreadyBooked);
        if (additionalSeats > 0) {
          if (trip.seatsTotal - 1 - trip.seatsBooked < additionalSeats) {
            throw new BookingError(409, 'В поездке недостаточно свободных мест');
          }

          const tripUpdate = await tx.trip.updateMany({
            where: {
              id: tripId,
              status: 'active',
              seatsBooked: trip.seatsBooked,
              seatsTotal: trip.seatsTotal,
            },
            data: { seatsBooked: { increment: additionalSeats } },
          });
          if (!tripUpdate.count) {
            throw new BookingError(409, 'Места изменились. Обновите список поездок');
          }

          const data = { status: 'confirmed', seatsCount: alreadyBooked + additionalSeats };
          await tx.booking.upsert({
            where: byPassengerAndTrip,
            create: { tripId, passengerId, ...data },
            update: data,
          });
        }

        if (requestId) {
          const updated = await tx.passengerRequest.updateMany({
            where: { id: requestId, requesterId: passengerId, status: 'pending' },
            data: { status: 'fulfilled', linkedTripId: tripId },
          });
          if (!updated.count) throw new BookingError(409, 'Заявка уже обработана');
        }

        const booking = await tx.booking.findUniqueOrThrow({
          where: byPassengerAndTrip,
          include: { trip: { include: { driver: true } }, passenger: true },
        });
        // Validate the response before committing so a failed response never leaves a booking behind.
        const response = createBookingResponseSchema.parse({
          booking: formatBookingResponse(booking),
          message: requestId ? 'Заявка связана с бронированием' : 'Место успешно забронировано!',
        });
        return { booking, response, additionalSeats };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      }
    );

    // Send notification to driver (async, don't wait)
    if (additionalSeats && booking.trip.driver.telegramChatId) {
      notifyNewBooking(
        booking.trip.driver.telegramChatId,
        booking.passenger?.name || 'Пассажир',
        booking.trip.date,
        booking.trip.time,
        booking.trip.fromCity,
        booking.trip.toCity,
        booking.seatsCount
      ).catch(err => log.error({ err }, 'Failed to send booking notification'));
    }

    res.status(additionalSeats ? 201 : 200).json(response);
  } catch (error) {
    if (error instanceof BookingError) {
      return res.status(error.status).json({ error: error.message });
    }
    if (isBookingConflict(error)) {
      return res
        .status(409)
        .json({ error: 'Бронь или заявка изменилась. Обновите список и повторите' });
    }
    log.error({ err: error }, 'Create booking error:');
    res.status(500).json({ error: 'Ошибка бронирования' });
  }
}

/**
 * GET /api/bookings/my
 * Мои бронирования
 */
router.get('/my', authMiddleware, async (req: Request, res: Response) => {
  try {
    const bookings = await req.prisma.booking.findMany({
      where: { passengerId: req.userId },
      include: {
        trip: {
          include: { driver: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    const response = getMyBookingsResponseSchema.parse({
      bookings: bookings.map(formatBookingResponse),
    });
    res.json(response);
  } catch (error) {
    log.error({ err: error }, 'Get my bookings error:');
    res.status(500).json({ error: 'Ошибка получения бронирований' });
  }
});

/**
 * GET /api/bookings/:id
 * Детали бронирования
 */
router.get('/:id', authMiddleware, async (req: Request, res: Response) => {
  try {
    const booking = await req.prisma.booking.findUnique({
      where: { id: req.params.id },
      include: {
        trip: {
          include: { driver: true },
        },
        passenger: true,
      },
    });

    if (!booking) {
      return res.status(404).json({ error: 'Бронирование не найдено' });
    }

    // Проверяем доступ (пассажир или водитель)
    if (booking.passengerId !== req.userId && booking.trip.driverId !== req.userId) {
      return res.status(403).json({ error: 'Нет доступа к этому бронированию' });
    }

    const response = getBookingResponseSchema.parse({
      booking: formatBookingResponse(booking),
    });
    res.json(response);
  } catch (error) {
    log.error({ err: error }, 'Get booking error:');
    res.status(500).json({ error: 'Ошибка получения бронирования' });
  }
});

/**
 * DELETE /api/bookings/:id
 * Отменить бронирование
 */
router.delete('/:id', authMiddleware, async (req: Request, res: Response) => {
  try {
    // Get booking with full details for notification
    const bookingForNotification = await req.prisma.booking.findUnique({
      where: { id: req.params.id },
      include: {
        trip: { include: { driver: true } },
        passenger: true,
      },
    });

    await req.prisma.$transaction(
      async tx => {
        const booking = await tx.booking.findUnique({
          where: { id: req.params.id },
          include: { trip: true },
        });

        if (!booking) {
          throw new BookingError(404, 'Бронирование не найдено');
        }

        if (booking.passengerId !== req.userId && booking.trip.driverId !== req.userId) {
          throw new BookingError(403, 'Нет прав на отмену этого бронирования');
        }

        if (booking.status === 'cancelled') {
          throw new BookingError(400, 'Бронирование уже отменено');
        }

        await cancelBookingAndReleaseSeats(tx, booking);
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      }
    );

    // Send notification about cancellation
    if (bookingForNotification) {
      const cancelledBy =
        bookingForNotification.passengerId === req.userId ? 'passenger' : 'driver';
      const notifyUserId =
        cancelledBy === 'passenger'
          ? bookingForNotification.trip.driver.telegramChatId
          : bookingForNotification.passenger.telegramChatId;

      if (notifyUserId) {
        notifyBookingCancelled(
          notifyUserId,
          cancelledBy,
          bookingForNotification.trip.date,
          bookingForNotification.trip.fromCity,
          bookingForNotification.trip.toCity
        ).catch(err => log.error({ err }, 'Failed to send cancellation notification'));
      }
    }

    res.json({ success: true, message: 'Бронирование отменено' });
  } catch (error) {
    if (error instanceof BookingError) {
      return res.status(error.status).json({ error: error.message });
    }
    if (isBookingConflict(error)) {
      return res.status(409).json({ error: 'Бронь изменилась. Обновите список и повторите' });
    }
    log.error({ err: error }, 'Cancel booking error:');
    res.status(500).json({ error: 'Ошибка отмены бронирования' });
  }
});

// ============ HELPERS ============

function formatUserResponse(user: UserBasic) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    avatarUrl: user.avatarUrl,
    phone: user.phone,
    bio: user.bio,
    position: user.position,
    homeCity: user.homeCity as 'Moscow' | 'Lipetsk',
    role: user.role as 'Driver' | 'Passenger' | 'Both',
    rating: user.rating,
    defaultPreferences: {
      music: user.prefMusic as 'Quiet' | 'Normal' | 'Loud',
      smoking: user.prefSmoking,
      pets: user.prefPets,
      baggage: user.prefBaggage as 'Hand' | 'Medium' | 'Suitcase',
      conversation: user.prefConversation as 'Chatty' | 'Quiet',
      ac: user.prefAc,
    },
  };
}

function formatTripResponse(trip: TripWithDriver) {
  return {
    id: trip.id,
    driverId: trip.driverId,
    driver: trip.driver ? formatUserResponse(trip.driver) : null,
    from: trip.fromCity as 'Moscow' | 'Lipetsk',
    to: trip.toCity as 'Moscow' | 'Lipetsk',
    date: trip.date,
    time: trip.time,
    pickupLocation: trip.pickupLocation,
    dropoffLocation: trip.dropoffLocation,
    seatsTotal: trip.seatsTotal,
    seatsBooked: trip.seatsBooked,
    preferences: {
      music: trip.prefMusic as 'Quiet' | 'Normal' | 'Loud',
      smoking: trip.prefSmoking,
      pets: trip.prefPets,
      baggage: trip.prefBaggage as 'Hand' | 'Medium' | 'Suitcase',
      conversation: trip.prefConversation as 'Chatty' | 'Quiet',
      ac: trip.prefAc,
    },
    comment: trip.comment,
    tripGroupId: trip.tripGroupId,
    isReturn: trip.isReturn,
  };
}

function formatBookingResponse(booking: BookingForFormatting) {
  const passenger = 'passenger' in booking ? booking.passenger : null;
  return bookingResponseSchema.parse({
    id: booking.id,
    tripId: booking.tripId,
    trip: booking.trip ? formatTripResponse(booking.trip) : null,
    passengerId: booking.passengerId,
    passenger: passenger ? formatUserResponse(passenger) : null,
    seatsCount: booking.seatsCount,
    status: booking.status as 'confirmed' | 'cancelled',
    createdAt: booking.createdAt,
  });
}

export default router;
