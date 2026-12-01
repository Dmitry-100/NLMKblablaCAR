import { PrismaClient } from '@prisma/client';
import express from 'express';
import supertest from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateAccessToken } from '../src/middleware/auth.js';
import bookingsRoutes from '../src/routes/bookings.js';
import requestsRoutes from '../src/routes/requests.js';
import tripsRoutes from '../src/routes/trips.js';
import { notifyMatchingTrip } from '../src/services/telegram.js';

vi.mock('../src/services/telegram.js', () => ({
  notifyMatchingTrip: vi.fn().mockResolvedValue(undefined),
  notifyNewBooking: vi.fn().mockResolvedValue(undefined),
  notifyBookingCancelled: vi.fn().mockResolvedValue(undefined),
  notifyTripCancelled: vi.fn().mockResolvedValue(undefined),
}));

// Run against an isolated Postgres database initialized with prisma db push.
const databaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)('Booking and passenger requests API', () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.prisma = prisma;
    next();
  });
  app.use('/api/bookings', bookingsRoutes);
  app.use('/api/requests', requestsRoutes);
  app.use('/api/trips', tripsRoutes);
  const api = supertest(app);
  const auth = (id: string) => `Bearer ${generateAccessToken(id, '')}`;
  const date = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const tripInput = {
    from: 'Moscow',
    to: 'Lipetsk',
    date,
    time: '13:00',
    pickupLocation: 'A',
    dropoffLocation: 'B',
    seatsTotal: 4,
  };
  let driverId: string;
  let passengerId: string;
  let tripId: string;
  let requestId: string;

  const accept = (id = passengerId, chosenTripId = tripId, chosenRequestId = requestId) =>
    api
      .post('/api/bookings/from-request')
      .set('Authorization', auth(id))
      .send({ tripId: chosenTripId, requestId: chosenRequestId });

  beforeEach(async () => {
    vi.clearAllMocks();
    driverId = (await prisma.user.create({ data: { name: 'Driver' } })).id;
    passengerId = (
      await prisma.user.create({ data: { name: 'Passenger', bio: 'Bio', telegramChatId: 123n } })
    ).id;
    const { body: requestBody } = await api
      .post('/api/requests')
      .set('Authorization', auth(passengerId))
      .send({
        from: 'Moscow',
        to: 'Lipetsk',
        dateFrom: date,
        dateTo: date,
        passengersCount: 2,
      })
      .expect(201);
    requestId = requestBody.request.id;
    const { body: tripBody } = await api
      .post('/api/trips')
      .set('Authorization', auth(driverId))
      .send(tripInput)
      .expect(201);
    tripId = tripBody.trip.id;
    await vi.waitFor(() =>
      expect(notifyMatchingTrip).toHaveBeenCalledWith(
        123n,
        'Driver',
        date,
        '13:00',
        'Moscow',
        'Lipetsk',
        requestId
      )
    );
  });

  afterAll(async () => prisma.$disconnect());

  it('returns a successful ordinary booking response with both complete profiles', async () => {
    const { body } = await api
      .post('/api/bookings')
      .set('Authorization', auth(passengerId))
      .send({ tripId })
      .expect(201);
    expect(body.booking).toMatchObject({
      passenger: { bio: 'Bio', phone: '', position: '' },
      trip: { driver: { bio: '', phone: '', position: '' }, seatsBooked: 1 },
      seatsCount: 1,
    });
  });

  it('books the requested seats and fulfills the request together; cancelling releases both seats', async () => {
    const { body } = await accept().expect(201);
    expect(body.booking).toMatchObject({ seatsCount: 2, trip: { seatsBooked: 2 } });
    expect(await prisma.passengerRequest.findUnique({ where: { id: requestId } })).toMatchObject({
      status: 'fulfilled',
      linkedTripId: tripId,
    });
    await accept().expect(409);
    await api
      .delete(`/api/bookings/${body.booking.id}`)
      .set('Authorization', auth(passengerId))
      .expect(200);
    expect(await prisma.trip.findUnique({ where: { id: tripId } })).toMatchObject({
      seatsBooked: 0,
    });
  });

  it('leaves the request and trip untouched when there are too few seats', async () => {
    await prisma.trip.update({ where: { id: tripId }, data: { seatsTotal: 2 } });
    await accept().expect(409);
    expect(await prisma.booking.count({ where: { tripId } })).toBe(0);
    expect(await prisma.trip.findUnique({ where: { id: tripId } })).toMatchObject({
      seatsBooked: 0,
    });
    expect(await prisma.passengerRequest.findUnique({ where: { id: requestId } })).toMatchObject({
      status: 'pending',
      linkedTripId: null,
    });
  });

  it('blocks another user, wrong routes, and trips outside the requested dates', async () => {
    const stranger = await prisma.user.create({ data: { name: 'Stranger' } });
    await accept(stranger.id).expect(404);
    await prisma.trip.update({
      where: { id: tripId },
      data: { fromCity: 'Lipetsk', toCity: 'Moscow' },
    });
    await accept().expect(400);
    await prisma.trip.update({
      where: { id: tripId },
      data: { fromCity: 'Moscow', toCity: 'Lipetsk', date: '2090-01-01' },
    });
    await accept().expect(400);
    expect(await prisma.booking.count({ where: { tripId } })).toBe(0);
  });

  it('extends an existing one-seat booking without counting it twice', async () => {
    const { body } = await api
      .post('/api/bookings')
      .set('Authorization', auth(passengerId))
      .send({ tripId })
      .expect(201);
    const result = await accept().expect(201);
    expect(result.body.booking).toMatchObject({
      id: body.booking.id,
      seatsCount: 2,
      trip: { seatsBooked: 2 },
    });
  });

  it('does not overbook when two passengers accept competing requests', async () => {
    const other = await prisma.user.create({ data: { name: 'Other' } });
    const otherRequest = await prisma.passengerRequest.create({
      data: {
        requesterId: other.id,
        fromCity: 'Moscow',
        toCity: 'Lipetsk',
        dateFrom: date,
        dateTo: date,
        passengersCount: 2,
      },
    });
    const results = await Promise.all([accept(), accept(other.id, tripId, otherRequest.id)]);
    expect(results.map(result => result.status).sort()).toEqual([201, 409]);
    expect(await prisma.trip.findUnique({ where: { id: tripId } })).toMatchObject({
      seatsBooked: 2,
    });
    expect(await prisma.booking.count({ where: { tripId, status: 'confirmed' } })).toBe(1);
    expect(
      await prisma.passengerRequest.count({ where: { linkedTripId: tripId, status: 'fulfilled' } })
    ).toBe(1);
  });

  it('does not notify when the newly published trip cannot fit the request', async () => {
    await api
      .post('/api/trips')
      .set('Authorization', auth(driverId))
      .send({ ...tripInput, seatsTotal: 2 })
      .expect(201);
    // Give the asynchronous notification query a chance to finish.
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(notifyMatchingTrip).toHaveBeenCalledTimes(1);
  });
});
