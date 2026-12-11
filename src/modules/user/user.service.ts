import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma.service';
import { CreateUserDto, UpdateUserDto } from './dto/user.dto';
import * as bcrypt from 'bcryptjs';
import { Prisma } from '@prisma/client';
import { ResetPasswordDto } from './dto/user.dto';
import { Workbook } from 'exceljs';
import { auditModuleAccessSelect } from '../audit/shared/audit-module-access';

@Injectable()
export class UserService {
  constructor(private readonly prisma: PrismaService) {}

  async create(dto: CreateUserDto) {
    const email = dto.email.replace(/\s+/g, '');

    const existing = await this.prisma.user.findFirst({
      where: {
        email: { equals: email, mode: 'insensitive' },
      },
    });

    if (existing) throw new BadRequestException('Email already registered');
    const hashedPassword = await bcrypt.hash(
      dto.password.replace(/\s+/g, ''),
      10,
    );

    return this.prisma.user.create({
      data: {
        name: dto.name,
        email: email,
        password: hashedPassword,
        role: dto.role,
        salesZoneId: dto.role === 'SALES' ? dto.salesZoneId : null,
        accessPickPack: dto.accessPickPack || false,
        accessLabelPrint: dto.accessLabelPrint || false,
        accessMaterialFgTransfer: dto.accessMaterialFgTransfer || false,
        accessMaterialDispatch: dto.accessMaterialDispatch || false,
        accessVehicleEntry: dto.accessVehicleEntry || false,
        accessLocationAccuracy: dto.accessLocationAccuracy || false,
        accessContentAccuracy: dto.accessContentAccuracy || false,
        accessPutAway: dto.accessPutAway || false,
        accessErpBarcode: dto.accessErpBarcode || false,
        accessAttachment: dto.accessAttachment || false,
        accessManualFgLocation: dto.accessManualFgLocation || false,
        accessBomCompletenessAudit: dto.role === 'USER' && (dto.accessBomCompletenessAudit ?? false),
        accessCycleCountAudit: dto.role === 'USER' && (dto.accessCycleCountAudit ?? false),
        accessLocationAudit: dto.role === 'USER' && (dto.accessLocationAudit ?? false),
        accessFreeStockAudit: dto.role === 'USER' && (dto.accessFreeStockAudit ?? false),
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        createdAt: true,
        updatedAt: true,
        accessPickPack: true,
        accessLabelPrint: true,
        accessMaterialFgTransfer: true,
        accessMaterialDispatch: true,
        accessVehicleEntry: true,
        accessLocationAccuracy: true,
        accessContentAccuracy: true,
        accessPutAway: true,
        accessErpBarcode: true,
        accessAttachment: true,
        accessManualFgLocation: true,
        ...auditModuleAccessSelect,
        salesZoneId: true,
        salesZone: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });
  }

  private buildUserWhere(
    role?: 'ADMIN' | 'SALES' | 'USER' | 'SUPER_ADMIN',
    search?: string,
  ): Prisma.UserWhereInput {
    const where: Prisma.UserWhereInput = {};
    if (role) {
      where.role = role;
    }
    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
        ...(role === 'USER'
          ? []
          : [{ salesZone: { name: { contains: search, mode: 'insensitive' as const } } }]),
      ];
    }
    return where;
  }

  async findAll(role?: 'ADMIN' | 'SALES' | 'USER' | 'SUPER_ADMIN', search?: string) {
    const where = this.buildUserWhere(role, search);

    return this.prisma.user.findMany({
      where,
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        createdAt: true,
        updatedAt: true,
        accessPickPack: true,
        accessLabelPrint: true,
        accessMaterialFgTransfer: true,
        accessMaterialDispatch: true,
        accessVehicleEntry: true,
        accessLocationAccuracy: true,
        accessContentAccuracy: true,
        accessPutAway: true,
        accessErpBarcode: true,
        accessAttachment: true,
        accessManualFgLocation: true,
        ...auditModuleAccessSelect,
        salesZoneId: true,
        salesZone: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async exportTerminalOperators(search?: string): Promise<Buffer> {
    const users = await this.prisma.user.findMany({
      where: this.buildUserWhere('USER', search),
      select: { id: true, name: true, email: true },
      orderBy: { createdAt: 'desc' },
    });

    const workbook = new Workbook();
    workbook.creator = 'DIMS';
    workbook.created = new Date();
    const sheet = workbook.addWorksheet('Terminal Operators', {
      views: [{ state: 'frozen', ySplit: 1 }],
    });
    sheet.columns = [
      { header: 'ID', key: 'id', width: 10 },
      { header: 'Name', key: 'name', width: 32 },
      { header: 'Email', key: 'email', width: 40 },
    ];
    sheet.getRow(1).font = { bold: true };
    users.forEach((u) => sheet.addRow(u));

    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  async update(id: number, dto: UpdateUserDto) {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) throw new NotFoundException('User not found');

    const updateData: any = {
      name: dto.name,
      email: dto.email,
      role: dto.role,
      salesZoneId: dto.salesZoneId,
      accessPickPack: dto.accessPickPack,
      accessLabelPrint: dto.accessLabelPrint,
      accessMaterialFgTransfer: dto.accessMaterialFgTransfer,
      accessMaterialDispatch: dto.accessMaterialDispatch,
      accessVehicleEntry: dto.accessVehicleEntry,
      accessLocationAccuracy: dto.accessLocationAccuracy,
      accessContentAccuracy: dto.accessContentAccuracy,
      accessPutAway: dto.accessPutAway,
      accessErpBarcode: dto.accessErpBarcode,
      accessAttachment: dto.accessAttachment,
      accessManualFgLocation: dto.accessManualFgLocation,
      accessBomCompletenessAudit: (dto.role ?? user.role) === 'USER' ? dto.accessBomCompletenessAudit ?? undefined : false,
      accessCycleCountAudit: (dto.role ?? user.role) === 'USER' ? dto.accessCycleCountAudit ?? undefined : false,
      accessLocationAudit: (dto.role ?? user.role) === 'USER' ? dto.accessLocationAudit ?? undefined : false,
      accessFreeStockAudit: (dto.role ?? user.role) === 'USER' ? dto.accessFreeStockAudit ?? undefined : false,
    };

    Object.keys(updateData).forEach(
      (key) => updateData[key] === undefined && delete updateData[key],
    );
    if (dto.email) {
      const email = dto.email.replace(/\s+/g, '');

      const duplicate = await this.prisma.user.findFirst({
        where: {
          email: { equals: email, mode: 'insensitive' },
          id: { not: id },
        },
      });

      if (duplicate) {
        throw new BadRequestException('Email or Username already in use');
      }

      updateData.email = email;
    }
    if (dto.password) {
      updateData.password = await bcrypt.hash(
        dto.password.replace(/\s+/g, ''),
        10,
      );
    } else {
      delete updateData.password;
    }

    if (dto.role && dto.role !== 'SALES') {
      updateData.salesZoneId = null;
    }

    return this.prisma.user.update({
      where: { id },
      data: updateData,
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        createdAt: true,
        updatedAt: true,
        accessPickPack: true,
        accessLabelPrint: true,
        accessMaterialFgTransfer: true,
        accessMaterialDispatch: true,
        accessVehicleEntry: true,
        accessLocationAccuracy: true,
        accessContentAccuracy: true,
        accessPutAway: true,
        accessErpBarcode: true,
        accessAttachment: true,
        accessManualFgLocation: true,
        ...auditModuleAccessSelect,
        salesZoneId: true,
        salesZone: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });
  }

  async remove(id: number) {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) throw new NotFoundException('User not found');

    if (user.role === 'ADMIN') {
      const adminCount = await this.prisma.user.count({
        where: { role: 'ADMIN' },
      });
      if (adminCount <= 1) {
        throw new BadRequestException(
          'At least one admin must remain in the system.',
        );
      }
    }

    const salesOrderCount = await this.prisma.salesOrder.count({
      where: { userId: id },
    });
    if (salesOrderCount > 0) {
      throw new BadRequestException(
        'Cannot delete user: this user has existing sales orders.',
      );
    }

    try {
      await this.prisma.user.delete({ where: { id } });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2003'
      ) {
        throw new BadRequestException(
          'Cannot delete user: This user is linked to one or more orders, dispatches, or other records. Reassign or clear those records first.',
        );
      }
      throw error;
    }
    return { message: 'User deleted successfully' };
  }

  async resetPassword(userId: number, dto: ResetPasswordDto) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    const isMatch = await bcrypt.compare(
      dto.oldPassword.replace(/\s+/g, ''),
      user.password,
    );
    if (!isMatch) {
      throw new BadRequestException('Incorrect old password');
    }

    const hashedPassword = await bcrypt.hash(
      dto.newPassword.replace(/\s+/g, ''),
      10,
    );
    return this.prisma.user.update({
      where: { id: userId },
      data: { password: hashedPassword },
      select: { id: true, email: true },
    });
  }

  async getMobileModules(userId: number) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        accessPickPack: true,
        accessLabelPrint: true,
        accessMaterialFgTransfer: true,
        accessMaterialDispatch: true,
        accessVehicleEntry: true,
        accessLocationAccuracy: true,
        accessContentAccuracy: true,
        accessPutAway: true,
        accessErpBarcode: true,
        accessAttachment: true,
        accessManualFgLocation: true,
        ...auditModuleAccessSelect,
      },
    });

    if (!user) throw new NotFoundException('User not found');

    return user;
  }
}
