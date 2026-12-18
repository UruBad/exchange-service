import { Body, Controller, Get, Inject, Param, Post, Query, Res } from '@nestjs/common';
import { type AuthUser, CurrentUser, Roles } from '../auth/decorators.js';
import { parseCreateTask, parseListQuery, parseReportQuery } from './input.js';
import { TasksService } from './tasks.service.js';

@Roles('initiator')
@Controller('api')
export class TasksController {
  constructor(@Inject(TasksService) private readonly tasks: TasksService) {}

  /** 201 for a new task, 200 for the one this key has already created. */
  @Post('tasks')
  async create(
    @CurrentUser() user: AuthUser,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: { status(code: number): unknown },
  ) {
    const { created, task } = await this.tasks.create(user.id, parseCreateTask(body));
    res.status(created ? 201 : 200);
    return task;
  }

  @Get('tasks')
  list(@CurrentUser() user: AuthUser, @Query() query: Record<string, unknown>) {
    return this.tasks.list(user.id, parseListQuery(query));
  }

  @Get('tasks/:id')
  get(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.tasks.get(user.id, id);
  }

  @Get('report')
  report(@CurrentUser() user: AuthUser, @Query() query: Record<string, unknown>) {
    return this.tasks.report(user.id, parseReportQuery(query));
  }
}
