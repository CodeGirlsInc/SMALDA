import { Controller, Get, HttpCode, HttpStatus, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { UserRole } from '../users/entities/user.entity';
import { ActivityTrackerService } from './activity-tracker.service';
import { FilterActivityDto } from './dto/filter-activity.dto';

/**
 * Admin-only endpoints for viewing tracked user activity.
 *
 * Mounted at `/admin/activity`. Every route here requires a valid JWT and the
 * ADMIN role.
 */
// Guard order matters: JwtAuthGuard runs first to authenticate and populate
// `req.user`, then RolesGuard reads that user to check the required role.
@Controller('admin/activity')
@UseGuards(JwtAuthGuard, RolesGuard)
// Class-level role requirement, so it applies to every handler in this
// controller, including any added later.
@Roles(UserRole.ADMIN)
export class ActivityTrackerController {
  constructor(private readonly activityTracker: ActivityTrackerService) {}

  /**
   * GET /admin/activity
   *
   * Returns a paginated list of activity records, narrowed by the optional
   * filters in `FilterActivityDto` (passed as query-string params).
   *
   * Response shape:
   *   - data:       the activity records for the requested page
   *   - total:      total number of records matching the filter (all pages)
   *   - page:       the page that was returned (1-based)
   *   - limit:      the page size that was used
   *   - totalPages: how many pages exist at this limit, for pagination UIs
   */
  @Get()
  // Explicit 200 for clarity; it is already the default for GET in Nest.
  @HttpCode(HttpStatus.OK)
  async list(@Query() filter: FilterActivityDto) {
    // Default to the first page of 20 when the client doesn't specify.
    // These defaults are echoed back in the response so the client knows
    // what was actually applied.
    const { page = 1, limit = 20 } = filter;

    // The service applies the filters and pagination, and returns the page of
    // results along with the unpaginated total.
    const { data, total } = await this.activityTracker.findActivities(filter);

    // totalPages is derived from the total count, rounded up so a partial
    // last page still counts as a page.
    return { data, total, page, limit, totalPages: Math.ceil(total / limit) };
  }
}
