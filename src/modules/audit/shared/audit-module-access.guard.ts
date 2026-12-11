import {
  applyDecorators, CanActivate, ExecutionContext, ForbiddenException,
  Injectable, SetMetadata, UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PrismaService } from '../../../prisma.service';
import type { AuthRequest } from '../../auth/types/auth-request.type';
import { auditModuleAccessFields } from './audit-module-access';
import { AUDIT_TYPE_LABELS, type AuditType } from './audit.constants';

const AUDIT_MODULE_REQUIRED = 'audit-module-required';

@Injectable()
export class AuditModuleAccessGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService, private readonly reflector: Reflector) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const auditType = this.reflector.get<AuditType>(AUDIT_MODULE_REQUIRED, context.getClass());
    const field = auditModuleAccessFields[auditType];
    const req = context.switchToHttp().getRequest<AuthRequest>();
    const user = field && req.user
      ? await this.prisma.user.findFirst({
          where: { id: Number(req.user.userId), role: 'USER', [field]: true },
          select: { id: true },
        })
      : null;
    if (!user) {
      throw new ForbiddenException({
        code: 'AUDIT_MODULE_ACCESS_DENIED',
        message: `You do not have access to ${AUDIT_TYPE_LABELS[auditType] ?? 'this audit module'}.`,
      });
    }
    return true;
  }
}

export const RequireAuditModule = (auditType: AuditType) =>
  applyDecorators(SetMetadata(AUDIT_MODULE_REQUIRED, auditType), UseGuards(AuditModuleAccessGuard));
