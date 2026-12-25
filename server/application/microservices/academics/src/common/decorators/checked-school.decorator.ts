import { createParamDecorator, type ExecutionContext } from '@nestjs/common';

/** The school `PermissionGuard` approved the request at, wherever the request named it. */
export const CheckedSchool = createParamDecorator(
  (_: unknown, context: ExecutionContext): string | undefined => context.switchToHttp().getRequest().checkedSchoolId,
);
