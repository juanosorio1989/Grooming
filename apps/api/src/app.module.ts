import { Module } from "@nestjs/common";
import { AvailabilityModule } from "./availability/availability.module.js";
import { AuditModule } from "./audit/audit.module.js";
import { AuthModule } from "./auth/auth.module.js";
import { BookingApiModule } from "./booking/booking-api.module.js";
import { BookingModule } from "./booking/booking.module.js";
import { CatalogModule } from "./catalog/catalog.module.js";
import { CustomersModule } from "./customers/customers.module.js";
import { PublicModule } from "./public/public.module.js";
import { PetsModule } from "./pets/pets.module.js";
import { ConfigModule } from "./config/config.module.js";
import { HealthModule } from "./health/health.module.js";
import { LocationModule } from "./location/location.module.js";
import { MailModule } from "./mail/mail.module.js";
import { MediaModule } from "./media/media.module.js";
import { NotificationsModule } from "./notifications/notifications.module.js";
import { PrismaModule } from "./prisma/prisma.module.js";
import { RateLimitModule } from "./rate-limit/rate-limit.module.js";
import { RealtimeModule } from "./realtime/realtime.module.js";
import { RedisModule } from "./redis/redis.module.js";
import { ResourcesModule } from "./resources/resources.module.js";
import { StaffModule } from "./staff/staff.module.js";
import { SettingsModule } from "./settings/settings.module.js";
import { TenancyModule } from "./tenancy/tenancy.module.js";
import { TrackingModule } from "./tracking/tracking.module.js";
import { VisitsModule } from "./visits/visits.module.js";

@Module({ imports: [ConfigModule, PrismaModule, RedisModule, RateLimitModule, TenancyModule, LocationModule, AuditModule, MailModule, AuthModule, HealthModule, SettingsModule, ResourcesModule, CatalogModule, StaffModule, CustomersModule, PetsModule, PublicModule, BookingModule, AvailabilityModule, BookingApiModule, MediaModule, RealtimeModule, VisitsModule, TrackingModule, NotificationsModule] })
export class AppModule {}
