import { Prisma } from '@prisma/client';

export class BookingError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export const isBookingConflict = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError &&
  ['P2034', 'P2002'].includes(error.code);

export async function cancelBookingAndReleaseSeats(
  tx: Prisma.TransactionClient,
  booking: { id: string; tripId: string; seatsCount: number }
) {
  const updated = await tx.booking.updateMany({
    where: { id: booking.id, status: 'confirmed' },
    data: { status: 'cancelled' },
  });
  if (!updated.count) {
    throw new BookingError(409, 'Бронирование уже было отменено');
  }

  const trip = await tx.trip.updateMany({
    where: { id: booking.tripId, seatsBooked: { gte: booking.seatsCount } },
    data: { seatsBooked: { decrement: booking.seatsCount } },
  });
  if (!trip.count) {
    throw new BookingError(409, 'Количество мест изменилось. Обновите список поездок');
  }
}
