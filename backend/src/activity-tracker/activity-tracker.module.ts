import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Activity } from './entities/activity.entity';
import { ActivityTrackerService } from './activity-tracker.service';
import { ActivityTrackerController } from './activity-tracker.controller';

/**
 * Feature module for tracking user activity and exposing it to admins.
 *
 * Bundles the `Activity` entity, the service that reads and writes it, and
 * the admin-only controller. Other modules can import this module to record
 * or query activity through `ActivityTrackerService`.
 */
@Module({
  // Registers the Activity repository for this module only, so the service
  // can inject it with @InjectRepository(Activity). The root TypeOrmModule
  // connection must be configured elsewhere (usually in AppModule).
  imports: [TypeOrmModule.forFeature([Activity])],

  // Instantiated and managed by Nest's DI container within this module.
  providers: [ActivityTrackerService],

  // Exposes the `/admin/activity` routes (JWT + ADMIN role required).
  controllers: [ActivityTrackerController],

  // Makes the service injectable in any module that imports this one, e.g.
  // so other features can log activity. The repository itself is not
  // exported, so other modules can't query the table directly.
  exports: [ActivityTrackerService],
})
export class ActivityTrackerModule {}
