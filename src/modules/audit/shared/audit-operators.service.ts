import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../../prisma.service';
import { auditModuleAccessFields, auditModuleAccessSelect } from './audit-module-access';
import { AUDIT_TYPE_LABELS, type AuditType } from './audit.constants';

export const AUDIT_OPERATOR_ROLE = 'USER';

export interface AuditOperator {
  id: number;
  name: string;
}

@Injectable()
export class AuditOperatorsService {
  constructor(private readonly prisma: PrismaService) {}

  async getOperators(auditType?: AuditType, includeIneligible = false, search?: string) {
    const term = typeof search === 'string' ? search.trim() : '';
    if (search !== undefined && term.length < 3) {
      return { message: 'Enter at least 3 characters.', count: 0, data: [] };
    }
    const contains = term.replace(/[\\%_]/g, '\\$&');
    const match = { contains, mode: 'insensitive' as const };
    const searchWhere = contains ? { OR: [{ name: match }, { email: match }] } : {};
    if (auditType && includeIneligible) {
      const accessField = auditModuleAccessFields[auditType];
      const users = await this.prisma.user.findMany({
        where: { role: AUDIT_OPERATOR_ROLE, ...searchWhere },
        select: { id: true, name: true, email: true, ...auditModuleAccessSelect },
        orderBy: { name: 'asc' },
      });
      return {
        message: 'Operators fetched successfully.',
        count: users.length,
        data: users.map(({ id, name, email, ...access }) => ({
          id, name, email, hasModuleAccess: access[accessField],
        })),
      };
    }

    const operators = await this.prisma.user.findMany({
      where: { role: AUDIT_OPERATOR_ROLE, ...searchWhere, ...(auditType && { [auditModuleAccessFields[auditType]]: true }) },
      select: { id: true, name: true, email: true },
      orderBy: { name: 'asc' },
    });
    return {
      message: 'Operators fetched successfully.',
      count: operators.length,
      data: operators,
    };
  }

  async checkOperatorIds(ids: number[], auditType: AuditType, db: Pick<PrismaService, 'user'> = this.prisma) {
    const unique = [...new Set(ids)];
    const users = unique.length
      ? await db.user.findMany({
          where: { id: { in: unique } },
          select: { id: true, name: true, role: true, ...auditModuleAccessSelect },
        })
      : [];
    const byId = new Map(users.map((u) => [u.id, u]));

    const valid = new Map<number, AuditOperator>();
    const notFound: number[] = [];
    const notOperator: { id: number; name: string; role: string }[] = [];
    const notGranted: AuditOperator[] = [];
    for (const id of unique) {
      const user = byId.get(id);
      if (!user) notFound.push(id);
      else if (user.role !== AUDIT_OPERATOR_ROLE) notOperator.push(user);
      else if (!user[auditModuleAccessFields[auditType]]) notGranted.push({ id: user.id, name: user.name });
      else valid.set(id, { id: user.id, name: user.name });
    }
    return { valid, notFound, notOperator, notGranted };
  }

  async getOperatorOrThrow(id: number, auditType: AuditType, db: Pick<PrismaService, 'user'> = this.prisma): Promise<AuditOperator> {
    const { valid, notFound, notOperator, notGranted } = await this.checkOperatorIds([id], auditType, db);
    if (notFound.length) {
      throw new BadRequestException({
        code: 'OPERATOR_NOT_FOUND',
        message: `Operator ID ${id} does not exist.`,
      });
    }
    if (notOperator.length) {
      throw new BadRequestException({
        code: 'INVALID_OPERATOR',
        message: `User ID ${id} (${notOperator[0].name}) is not a Terminal Operator (role ${AUDIT_OPERATOR_ROLE}).`,
      });
    }
    if (notGranted.length) {
      throw new BadRequestException({
        code: 'OPERATOR_MODULE_ACCESS_DENIED',
        message: `Operator ID ${id} does not have access to ${AUDIT_TYPE_LABELS[auditType]}.`,
      });
    }
    return valid.get(id)!;
  }
}
