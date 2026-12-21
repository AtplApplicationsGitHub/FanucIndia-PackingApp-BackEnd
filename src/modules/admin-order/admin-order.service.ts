import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma.service';
import { UpdateAdminOrderDto } from './dto/update-admin-order.dto';
import { BulkAssignOrderDto } from './dto/bulk-assign-order.dto';
import { Prisma } from '@prisma/client';
import * as ExcelJS from 'exceljs';
import {
  getDateOnlyRange,
  getSingleDateOnlyRange,
  normalizeDateOnlyForWrite,
  parseYmdDateOnly,
} from '../../common/utils/date-only.util';

@Injectable()
export class AdminOrderService {
  constructor(private prisma: PrismaService) {}

  async findAll(query: any, user: { userId: number }) {
    const {
      page = 1,
      limit = 20,
      search: rawSearch,
      date,
      sortBy = 'createdAt',
      sortOrder = 'desc',
      startDate,
      endDate,
      paymentClearance,
      salesZoneId,
      statusFilter,
    } = query;

    const parsedPage = Number(page) > 0 ? Number(page) : 1;
    const parsedLimit =
      Number(limit) > 0 && Number(limit) <= 100 ? Number(limit) : 20;

    const allowedSortFields = [
      'createdAt',
      'priority',
      'status',
      'deliveryDate',
    ];
    const allowedSortOrders = ['asc', 'desc'];
    const sortField = allowedSortFields.includes(sortBy) ? sortBy : 'createdAt';
    const orderDirection = allowedSortOrders.includes(sortOrder)
      ? sortOrder
      : 'desc';

    const where: Prisma.SalesOrderWhereInput = {};

    if (typeof paymentClearance === 'string' && paymentClearance !== '') {
      where.paymentClearance = paymentClearance === 'true';
    }

    if (typeof salesZoneId === 'string' && salesZoneId !== '') {
      const zoneIdNum = Number(salesZoneId);
      if (!Number.isNaN(zoneIdNum)) where.salesZoneId = zoneIdNum;
    }

    if (typeof statusFilter === 'string' && statusFilter !== '') {
      if (statusFilter === 'None') {
        where.AND = [
          ...(Array.isArray(where.AND) ? where.AND : []),
          { OR: [{ status: null }, { status: '' }] },
        ];
      } else {
        where.status = statusFilter;
      }
    }

    const deliveryDateRange = getDateOnlyRange(startDate, endDate);

    if (deliveryDateRange) {
      where.deliveryDate = {
        ...(where.deliveryDate as object),
        ...deliveryDateRange,
      };
    }

    const search = rawSearch
      ? rawSearch.trim().replace(/\s+/g, ' ')
      : undefined;

    if (search) {
      const lower = search.toLowerCase();
      const num = Number(search);

      const isValidInt =
        Number.isInteger(num) && num <= 2147483647 && num >= -2147483648;

      where.OR = [
        {
          customer: { is: { name: { contains: search, mode: 'insensitive' } } },
        },
        { user: { is: { name: { contains: search, mode: 'insensitive' } } } },
        {
          product: { is: { name: { contains: search, mode: 'insensitive' } } },
        },
        {
          transporter: {
            is: { name: { contains: search, mode: 'insensitive' } },
          },
        },
        {
          plantCode: { contains: search, mode: 'insensitive' },
        },
        {
          salesZone: {
            is: { name: { contains: search, mode: 'insensitive' } },
          },
        },
        {
          packConfig: {
            is: { configName: { contains: search, mode: 'insensitive' } },
          },
        },
        {
          assignedUser: {
            is: { name: { contains: search, mode: 'insensitive' } },
          },
        },

        { saleOrderNumber: { contains: search, mode: 'insensitive' } },
        { outboundDelivery: { contains: search, mode: 'insensitive' } },
        { transferOrder: { contains: search, mode: 'insensitive' } },
        { status: { contains: search, mode: 'insensitive' } },
        { specialRemarks: { contains: search, mode: 'insensitive' } },
        { labelRemarks: { contains: search, mode: 'insensitive' } },

        ...(lower === 'yes' || lower === 'no'
          ? [{ paymentClearance: { equals: lower === 'yes' } }]
          : []),
        ...(isValidInt ? [{ priority: { equals: num } }] : []),
      ];
    }

    if (date) {
      where.deliveryDate = getSingleDateOnlyRange(date);
    }

    try {
      const total = await this.prisma.salesOrder.count({ where });
      if (total === 0) {
        return { total: 0, page: 1, limit: 0, data: [] };
      }

      const skip = (parsedPage - 1) * parsedLimit;
      const take = parsedLimit;

      const data = await this.prisma.salesOrder.findMany({
        where,
        orderBy: { [sortField]: orderDirection },
        skip,
        take,
        include: {
          user: { select: { id: true, name: true, email: true } },
          product: { select: { id: true, name: true } },
          transporter: { select: { id: true, name: true } },
          salesZone: { select: { id: true, name: true } },
          packConfig: { select: { id: true, configName: true } },
          assignedUser: { select: { id: true, name: true, email: true } },
          issueAssignedUser: { select: { id: true, name: true, email: true } },
          packingAssignedUser: {
            select: { id: true, name: true, email: true },
          },
          materialData: {
            select: { A_D_F: true },
            take: 1,
          },
          _count: {
            select: {
              materialData: true,
              soChatNotifications: { where: { userId: user.userId } },
            },
          },
        },
      });

      return {
        total,
        page: parsedPage,
        limit: parsedLimit,
        data: data.map(({ _count, ...order }) => ({
          ...order,
          hasMaterialData: order.isErpImported === 1,
          notificationCount: _count.soChatNotifications,
        })),
      };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientValidationError) {
        throw new BadRequestException(err.message);
      }
      throw new BadRequestException('Failed to fetch sales orders.');
    }
  }

  async update(
    id: number,
    dto: UpdateAdminOrderDto,
    user: { userId: number; role: string; name: string },
  ) {
    const order = await this.prisma.salesOrder.findUnique({ where: { id } });
    if (!order) {
      throw new NotFoundException('Order not found');
    }

    if (
      user.role === 'USER' &&
      order.assignedUserId !== user.userId &&
      order.issueAssignedUserId !== user.userId &&
      order.packingAssignedUserId !== user.userId
    ) {
      throw new ForbiddenException(
        'You can only update orders assigned to you.',
      );
    }

    if (user.role === 'USER') {
      if (Object.keys(dto).length > 1 || !('fgLocation' in dto)) {
        throw new ForbiddenException(
          'You are only allowed to update the FG Location.',
        );
      }
    }

    let addressToSave: string | null | undefined = dto.address;

    if (addressToSave === undefined && dto.customerId) {
      const customer = await this.prisma.customer.findUnique({
        where: { id: dto.customerId },
      });
      if (customer) addressToSave = customer.address;
    }

    if (dto.deliveryDate) {
      const normalizedDeliveryDate = normalizeDateOnlyForWrite(
        dto.deliveryDate,
      );

      if (normalizedDeliveryDate) {
        dto.deliveryDate = normalizedDeliveryDate;
      }
    }

    const { customerId, customerNameText, ...rest } = dto;

    if (rest.priority === null) {
      delete rest.priority;
    }

    const data: Prisma.SalesOrderUncheckedUpdateInput = {
      ...rest,
      UpdatedBy: user.name,
      UpdatedDate: new Date(),
      ...(addressToSave !== undefined && { address: addressToSave }),
    };

    // Check if there is an explicit intent to update customer fields from the DTO
    if (customerNameText !== undefined || customerId !== undefined) {
      if (customerNameText !== undefined && customerNameText !== null) {
        data.customerNameText = customerNameText;
        data.customerId = null;
      } else if (customerId !== undefined && customerId !== null) {
        data.customerId = customerId;
        data.customerNameText = null;
      } else {
        // Both are explicitly null, meaning the user cleared the customer input entirely.
        data.customerId = null;
        data.customerNameText = null;
      }
    }

    if (
      dto.status === undefined &&
      dto.priority !== undefined &&
      dto.priority !== null &&
      order.status === null
    ) {
      data.status = 'R105';
    }

    const now = new Date();

    const oldStatus = order.status;
    const newStatus = dto.status;

    if (newStatus !== undefined && newStatus !== oldStatus) {
      data.status = newStatus;

      const clearStepperFrom = async (statuses: string[]) => {
        await this.prisma.sO_Status_Stepper.updateMany({
          where: {
            salesOrderId: order.id,
            status: { in: statuses },
          },
          data: {
            createdDateTime: null,
            updatedBy: user.name,
          },
        });
      };

      const completeStepper = async (status: string) => {
        await this.prisma.sO_Status_Stepper.upsert({
          where: {
            salesOrderId_status: {
              salesOrderId: order.id,
              status,
            },
          },
          update: {
            createdDateTime: now,
            updatedBy: user.name,
          },
          create: {
            salesOrderNumber: order.saleOrderNumber,
            salesOrderId: order.id,
            status,
            createdDateTime: now,
            updatedBy: user.name,
          },
        });
      };

      if (newStatus === null) {
        data.fgLocation = Prisma.DbNull;

        await clearStepperFrom([
          'Under Issue',
          'Issued',
          'Under Packing',
          'Packed',
          'WIP Storage',
          'Ready for Dispatch',
          'Dispatched',
        ]);
      }

      if (newStatus === 'R105') {
        data.fgLocation = Prisma.DbNull;

        await completeStepper('To be Issued');

        await completeStepper('Under Issue');

        await clearStepperFrom([
          'Issued',
          'Under Packing',
          'Packed',
          'WIP Storage',
          'Ready for Dispatch',
          'Dispatched',
        ]);
      }

      if (newStatus === 'W105') {
        await completeStepper('To be Issued');
        await completeStepper('Under Issue');
        await completeStepper('Issued');

        if (order.packingAssignedUserId) {
          await completeStepper('Under Packing');
        }

        await clearStepperFrom([
          'Packed',
          'WIP Storage',
          'Ready for Dispatch',
          'Dispatched',
        ]);
      }

      if (newStatus === 'F105') {
        await completeStepper('To be Issued');
        await completeStepper('Under Issue');
        await completeStepper('Issued');
        await completeStepper('Under Packing');
        await completeStepper('Packed');

        await clearStepperFrom([
          'WIP Storage',
          'Ready for Dispatch',
          'Dispatched',
        ]);
      }

      if (newStatus === 'Dispatched') {
        data.fgLocation = Prisma.DbNull;
        data.assignedUserId = null;

        await completeStepper('To be Issued');
        await completeStepper('Under Issue');
        await completeStepper('Issued');
        await completeStepper('Under Packing');
        await completeStepper('Packed');
        await completeStepper('WIP Storage');
        await completeStepper('Ready for Dispatch');
        await completeStepper('Dispatched');
      }
    }

    // 1. Handle Issue Assignment Stepper
    if (
      dto.issueAssignedUserId &&
      order.issueAssignedUserId !== dto.issueAssignedUserId
    ) {
      if (order.status === 'R105' || !order.status) {
        await this.prisma.sO_Status_Stepper.updateMany({
          where: {
            salesOrderNumber: order.saleOrderNumber,
            status: 'Under Issue',
            createdDateTime: null,
          },
          data: {
            createdDateTime: now,
            updatedBy: user.name,
          },
        });
      }
    }

    // 2. Handle Packing Assignment Stepper
    if (
      dto.packingAssignedUserId &&
      order.packingAssignedUserId !== dto.packingAssignedUserId
    ) {
      if (order.status === 'W105') {
        await this.prisma.sO_Status_Stepper.updateMany({
          where: {
            salesOrderNumber: order.saleOrderNumber,
            status: 'Under Packing',
            createdDateTime: null,
          },
          data: {
            createdDateTime: now,
            updatedBy: user.name,
          },
        });
      }
    }

    // Set IA_Time when Issue user is assigned/changed
    if (
      dto.issueAssignedUserId !== undefined &&
      order.issueAssignedUserId !== dto.issueAssignedUserId
    ) {
      data.IA_Time = now;
    }

    // Set PA_Time when Packing user is assigned/changed
    if (
      dto.packingAssignedUserId !== undefined &&
      order.packingAssignedUserId !== dto.packingAssignedUserId
    ) {
      data.PA_Time = now;
    }

    if (dto.fgLocation && order.fgLocation !== dto.fgLocation) {
      await this.prisma.sO_Status_Stepper.updateMany({
        where: {
          salesOrderNumber: order.saleOrderNumber,
          status: 'WIP Storage',
        },
        data: {
          createdDateTime: now,
          updatedBy: user.name,
        },
      });
      data.FGUpdatedBy = user.name;
      data.FGUpdatedDateTime = now;
    }

    return this.prisma.salesOrder.update({
      where: { id },
      data,
    });
  }

  async remove(id: number, password?: string) {
    const config = await this.prisma.order_Delete_Password.findFirst();
    if (!config) {
      throw new BadRequestException('Super password not configured');
    }
    if (config.password !== password) {
      throw new BadRequestException('Incorrect Password');
    }

    const order = await this.prisma.salesOrder.findUnique({
      where: { id },
      select: { id: true, saleOrderNumber: true, outboundDelivery: true },
    });

    if (!order) throw new NotFoundException('Sales order not found');

    const erpImportLogKeys = [
      order.saleOrderNumber,
      order.outboundDelivery
        ? `${order.saleOrderNumber}_${order.outboundDelivery}`
        : null,
    ].filter((value): value is string => Boolean(value));

    await this.prisma.$transaction(async (tx) => {
      await tx.dispatch_SO.deleteMany({ where: { salesOrderId: id } });
      await tx.eRP_Material_Data.deleteMany({ where: { salesOrderId: id } });
      await tx.eRP_Material_File.deleteMany({ where: { salesOrderId: id } });
      await tx.eRP_Data_Cron_Logs.deleteMany({
        where: {
          saleOrderNumber: { in: erpImportLogKeys, mode: 'insensitive' },
        },
      });
      await tx.salesOrder.delete({ where: { id } });
    });

    return { message: 'Sales order deleted successfully' };
  }

  async getSuperPassword() {
    const config = await this.prisma.order_Delete_Password.findFirst();
    return { password: config?.password ?? '' };
  }

  async updateSuperPassword(newPassword: string) {
    const existing = await this.prisma.order_Delete_Password.findFirst();
    if (existing) {
      return this.prisma.order_Delete_Password.update({
        where: { id: existing.id },
        data: { password: newPassword },
      });
    } else {
      return this.prisma.order_Delete_Password.create({
        data: { id: 1, password: newPassword },
      });
    }
  }

  async bulkAssign(
    dto: BulkAssignOrderDto,
    user: { userId: number; name: string },
  ) {
    const {
      salesOrderIds,
      assignedUserId,
      issueUserId,
      packingUserId,
      skipIssueStage,
      skipPackingStage,
      priority,
      deliveryDate,
      paymentClearance,
    } = dto;
    const now = new Date();

    const parsedDeliveryDate = deliveryDate
      ? normalizeDateOnlyForWrite(deliveryDate)
      : undefined;

    if (deliveryDate != null && (
      typeof deliveryDate !== 'string' || !parsedDeliveryDate ||
      deliveryDate.trim().slice(0, 10) !== parsedDeliveryDate.slice(0, 10)
    )) {
      throw new BadRequestException('Invalid Required Date. Use YYYY-MM-DD.');
    }
    if (parsedDeliveryDate) {
      // Compare date-only values against today in India, not the server timezone.
      const today = new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
      if (parsedDeliveryDate.slice(0, 10) < today) {
        throw new BadRequestException('Required Date must be today or a future date.');
      }
    }

    const isDateOrPaymentOnly =
      (parsedDeliveryDate !== undefined || paymentClearance !== undefined) &&
      [assignedUserId, issueUserId, packingUserId, skipIssueStage, skipPackingStage, priority]
        .every((value) => value === undefined);

    if (isDateOrPaymentOnly) {
      const ids = [...new Set(salesOrderIds)];
      if (!ids.length) throw new BadRequestException('Select at least one order.');

      // Update only the requested metadata. Keep status, allocation and stepper intact.
      // Match current status at write time, so a concurrent dispatch cannot slip through.
      return this.prisma.$transaction(async (tx) => {
        const excludedStatuses = paymentClearance !== undefined
          ? ['Dispatched', 'F105']
          : ['Dispatched'];
        const result = await tx.salesOrder.updateMany({
          where: { id: { in: ids }, OR: [
            { status: null },
            { status: { notIn: excludedStatuses } },
          ] },
          data: {
            ...(parsedDeliveryDate !== undefined ? { deliveryDate: parsedDeliveryDate } : {}),
            ...(paymentClearance !== undefined ? { paymentClearance } : {}),
            UpdatedBy: user.name,
            UpdatedDate: now,
          },
        });
        if (result.count !== ids.length) {
          throw new BadRequestException(
            'One or more orders are missing, dispatched, or no longer eligible for the selected update. Refresh the list and try again.',
          );
        }
        return { message: 'Bulk assignment successful', count: result.count };
      });
    }

    const orders = await this.prisma.salesOrder.findMany({
      where: { id: { in: salesOrderIds } },
      select: {
        id: true,
        status: true,
        saleOrderNumber: true,
        assignedUserId: true,
        issueAssignedUserId: true,
        packingAssignedUserId: true,
      },
    });

    if (orders.length === 0) {
      throw new NotFoundException('No valid orders found for the provided IDs');
    }

    await this.prisma.$transaction(async (tx) => {
      for (const order of orders) {
        const currentStatus = order.status || 'R105';

        // 1. Handle "Under Issue" Stepper Trigger
        // Only trigger if we are at R105 and the Issue user is genuinely changing
        const isIssueUserChanging =
          issueUserId !== undefined &&
          order.issueAssignedUserId !== issueUserId;

        if (isIssueUserChanging && currentStatus === 'R105') {
          await tx.sO_Status_Stepper.updateMany({
            where: {
              salesOrderNumber: order.saleOrderNumber,
              status: 'Under Issue',
              createdDateTime: null,
            },
            data: { createdDateTime: now, updatedBy: user.name },
          });
        }

        // 2. Handle "Under Packing" Stepper Trigger
        // Only trigger if we are already at W105 and the Packing user is genuinely changing
        const isPackingUserChanging =
          packingUserId !== undefined &&
          order.packingAssignedUserId !== packingUserId;

        if (isPackingUserChanging && currentStatus === 'W105') {
          await tx.sO_Status_Stepper.updateMany({
            where: {
              salesOrderNumber: order.saleOrderNumber,
              status: 'Under Packing',
              createdDateTime: null,
            },
            data: { createdDateTime: now, updatedBy: user.name },
          });
        }

        // 3. Handle General assignedUserId change (if you are still using this for fallback)
        const isGeneralUserChanging =
          assignedUserId !== undefined &&
          order.assignedUserId !== assignedUserId;

        // 4. Construct Data for Order Update
        const updateData: Prisma.SalesOrderUncheckedUpdateInput = {
          UpdatedBy: user.name,
          UpdatedDate: now,
        };

        // Apply new user assignments
        if (isGeneralUserChanging) updateData.assignedUserId = assignedUserId;
        if (issueUserId !== undefined)
          updateData.issueAssignedUserId = issueUserId;
        if (packingUserId !== undefined)
          updateData.packingAssignedUserId = packingUserId;

        if (isIssueUserChanging) updateData.IA_Time = now;
        if (isPackingUserChanging) updateData.PA_Time = now;

        // Apply skip stages
        if (skipIssueStage !== undefined)
          updateData.skipIssueStage = skipIssueStage;
        if (skipPackingStage !== undefined)
          updateData.skipPackingStage = skipPackingStage;

        // Apply priority
        if (priority !== undefined) {
          updateData.priority = priority;
        }

        if (parsedDeliveryDate !== undefined) {
          updateData.deliveryDate = parsedDeliveryDate;
        }

        if (paymentClearance !== undefined) {
          updateData.paymentClearance = paymentClearance;
        }

        // 5. Update Status to R105 ONLY if it's currently null AND a priority is explicitly set
        if (!order.status && priority !== undefined && priority !== null) {
          updateData.status = 'R105';
        }

        // Finally, update the SalesOrder record
        if (parsedDeliveryDate !== undefined) {
          const result = await tx.salesOrder.updateMany({
            where: { id: order.id, OR: [{ status: null }, { status: { notIn: ['F105', 'Dispatched'] } }] },
            data: updateData,
          });
          if (!result.count) {
            throw new BadRequestException('Packed or dispatched orders cannot be changed by combined assignment and date updates.');
          }
        } else {
          await tx.salesOrder.update({
            where: { id: order.id },
            data: updateData,
          });
        }
      }
    });

    return { message: 'Bulk assignment successful', count: orders.length };
  }

  async fetchActiveOrders(includeF105 = false) {
    const data = await this.prisma.salesOrder.findMany({
      where: {
        OR: [
          { status: null }, { status: 'R105' }, { status: 'W105' },
          ...(includeF105 ? [{ status: 'F105' }] : []),
        ],
      },
      select: {
        id: true,
        saleOrderNumber: true,
        outboundDelivery: true,
        transferOrder: true,
        deliveryDate: true,
        paymentClearance: true,
        status: true,
        priority: true,
        skipStage: true,
        isErpImported: true,
        plantCode: true,
        specialRemarks: true,
        additionalRemarks: true,
        labelRemarks: true,
        fgLocation: true,
        binCount: true,
        transporter: { select: { name: true } },
        packConfig: { select: { configName: true } },

        user: {
          select: { name: true },
        },
        product: {
          select: { name: true },
        },
        salesZone: {
          select: { name: true },
        },
        assignedUser: { select: { name: true, email: true } },
        issueAssignedUser: { select: { name: true, email: true } },
        packingAssignedUser: { select: { name: true, email: true } },
        issueAssignedUserId: true,
        packingAssignedUserId: true,
        skipIssueStage: true,
        skipPackingStage: true,
        customer: {
          select: { name: true },
        },
        customerId: true,
        customerNameText: true,
        materialData: {
          select: { A_D_F: true },
          take: 1,
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    const failedLogKeys = new Set<string>();

    const orderKeys = data
      .filter((o) => o.saleOrderNumber && o.outboundDelivery)
      .map((o) => `${o.saleOrderNumber}_${o.outboundDelivery}`);

    if (orderKeys.length > 0) {
      const failedLogs = await this.prisma.eRP_Data_Cron_Logs.findMany({
        where: {
          status: 'Failed',
          saleOrderNumber: { in: orderKeys },
        },
        distinct: ['saleOrderNumber'],
        select: { saleOrderNumber: true },
      });

      failedLogs.forEach((log) => failedLogKeys.add(log.saleOrderNumber));
    }

    return data.map((order) => ({
      id: order.id,
      userName: order.user?.name,
      product: order.product?.name,
      saleOrderNumber: order.saleOrderNumber,
      outboundDelivery: order.outboundDelivery,
      transferOrder: order.transferOrder,
      requiredDate: order.deliveryDate,
      payment: order.paymentClearance,
      salesZone: order.salesZone?.name,
      customer: order.customer?.name || order.customerNameText,
      customerId: order.customerId,
      status: order.status,
      priority: order.priority,
      assignedUser: order.assignedUser?.name,
      issueUserId: order.issueAssignedUserId,
      issueUser: order.issueAssignedUser,
      packingUserId: order.packingAssignedUserId,
      packingUser: order.packingAssignedUser,
      skipIssueStage: order.skipIssueStage,
      skipPackingStage: order.skipPackingStage,
      skipStage: order.skipStage,
      hasMaterialData: order.isErpImported === 1,
      hasFailedImport:
        order.isErpImported === 0 &&
        !!order.saleOrderNumber &&
        !!order.outboundDelivery &&
        failedLogKeys.has(`${order.saleOrderNumber}_${order.outboundDelivery}`),
      plantCode: order.plantCode,
      specialRemarks: order.specialRemarks,
      additionalRemarks: order.additionalRemarks,
      labelRemarks: order.labelRemarks,
      fgLocation: order.fgLocation,
      binCount: order.binCount,
      transporter: order.transporter,
      packConfig: order.packConfig,
      materialData: order.materialData,
    }));
  }

  async bulkUpdateSkipStage(dto: {
    salesOrderIds: number[];
    skipStage: boolean | null;
  }) {
    const { salesOrderIds, skipStage } = dto;

    const orders = await this.prisma.salesOrder.findMany({
      where: { id: { in: salesOrderIds } },
      select: {
        id: true,
        saleOrderNumber: true,
        isErpImported: true,
        status: true,
      },
    });

    if (orders.length === 0) {
      throw new NotFoundException('No valid orders found for the provided IDs');
    }

    const validOrderIds: number[] = [];
    const invalidOrderNumbers: string[] = [];

    for (const order of orders) {
      if (skipStage === true) {
        if (order.status === 'W105') {
          // Allow W105 to skip packing stage directly
          validOrderIds.push(order.id);
        } else if (!order.status || order.status === 'R105') {
          // For Issue stage, ERP data must be imported
          if (order.isErpImported === 1) {
            validOrderIds.push(order.id);
          } else {
            invalidOrderNumbers.push(order.saleOrderNumber);
          }
        }
      } else {
        // If un-skipping (false or null), allow it for all selected
        validOrderIds.push(order.id);
      }
    }

    if (validOrderIds.length > 0) {
      await this.prisma.salesOrder.updateMany({
        where: { id: { in: validOrderIds } },
        data: { skipStage },
      });
    }

    let message = skipStage
      ? `Successfully updated skip stage for ${validOrderIds.length} order(s).`
      : `Canceled skip stage for ${validOrderIds.length} order(s).`;

    if (invalidOrderNumbers.length > 0) {
      message += ` Material Data Pending: ${invalidOrderNumbers.join(', ')}.`;
    }

    return {
      message,
      updatedCount: validOrderIds.length,
      skippedCount: invalidOrderNumbers.length,
      skippedOrders: invalidOrderNumbers,
    };
  }

  async processExcelImport(fileBuffer: Buffer, user: any) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(fileBuffer as any);
    const worksheet = workbook.worksheets[0];

    const normalizeExcelDeliveryDate = (value: unknown): Date | undefined => {
      if (!value) return undefined;

      if (value instanceof Date) {
        return new Date(
          Date.UTC(
            value.getFullYear(),
            value.getMonth(),
            value.getDate(),
            0,
            0,
            0,
            0,
          ),
        );
      }

      const raw = String(value).trim();
      if (!raw) return undefined;

      const ymdMatch = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw);

      if (ymdMatch) {
        return parseYmdDateOnly(raw);
      }

      const dmyMatch = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(raw);

      if (dmyMatch) {
        const d = Number(dmyMatch[1]);
        const m = Number(dmyMatch[2]);
        const y = Number(dmyMatch[3]);

        return new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0));
      }

      const fallback = new Date(raw);
      if (Number.isNaN(fallback.getTime())) return undefined;

      return new Date(
        Date.UTC(
          fallback.getFullYear(),
          fallback.getMonth(),
          fallback.getDate(),
          0,
          0,
          0,
          0,
        ),
      );
    };

    if (!worksheet) throw new BadRequestException('Invalid Excel file');

    // Safely map headers to their column indexes (ExcelJS columns are 1-based)
    const headerRow = worksheet.getRow(1);
    const colMap: Record<string, number> = {};

    headerRow.eachCell((cell, colNumber) => {
      if (cell.value) {
        colMap[cell.value.toString().trim().toUpperCase()] = colNumber;
      }
    });

    if (!colMap['SALE ORDER NUMBER']) {
      throw new BadRequestException(
        'Invalid File Format. Missing "SALE ORDER NUMBER" column.',
      );
    }

    // Start transaction for atomic updates
    return this.prisma.$transaction(async (tx) => {
      for (let i = 2; i <= worksheet.rowCount; i++) {
        const row = worksheet.getRow(i);

        const getCellString = (colName: string) => {
          if (!colMap[colName]) return undefined;
          let val = row.getCell(colMap[colName]).value;

          if (val === null || val === undefined) return undefined;

          if (typeof val === 'object') {
            if (val instanceof Date) {
            } else if ('formula' in val || (val as any).result !== undefined) {
              let res = (val as any).result;
              if (res && typeof res === 'object') {
                if (res.error) return undefined;
                if (res.richText && Array.isArray(res.richText)) {
                  val = res.richText.map((rt: any) => rt.text || '').join('');
                } else if (res.text) {
                  val =
                    typeof res.text === 'object' && res.text.richText
                      ? res.text.richText
                          .map((rt: any) => rt.text || '')
                          .join('')
                      : res.text;
                } else {
                  val = '';
                }
              } else {
                val = res;
              }
            } else if (
              'richText' in val &&
              Array.isArray((val as any).richText)
            ) {
              val = (val as any).richText
                .map((rt: any) => rt.text || '')
                .join('');
            } else if ('text' in val) {
              let textVal = (val as any).text;
              if (
                typeof textVal === 'object' &&
                textVal.richText &&
                Array.isArray(textVal.richText)
              ) {
                val = textVal.richText.map((rt: any) => rt.text || '').join('');
              } else if (typeof textVal === 'object') {
                val = '';
              } else {
                val = textVal;
              }
            } else {
              val = '';
            }
          }

          if (val === null || val === undefined || val === '') return undefined;

          return String(val)
            .replace(/[\s\uFEFF\xA0]+/g, ' ')
            .trim();
        };

        const saleOrderNumber = getCellString('SALE ORDER NUMBER');
        if (!saleOrderNumber) continue;

        const excelOBD = getCellString('OUT BOUND DELIVERY');

        // 2. Fetch the DB Order using BOTH SO Number AND Outbound Delivery
        const dbOrder = await tx.salesOrder.findFirst({
          where: {
            saleOrderNumber: saleOrderNumber,
            // Prisma expects a string. If Excel OBD is undefined/empty, we strictly pass an empty string ''
            outboundDelivery: excelOBD || '',
          },
          include: {
            product: true,
            transporter: true,
            packConfig: true,
            customer: true,
            salesZone: true,
          },
        });

        if (!dbOrder) {
          throw new BadRequestException(
            `Row ${i}: Invalid SO. Sale Order Number '${saleOrderNumber}' (OBD: '${excelOBD || ''}') does not exist in the database. Adding new Orders via Excel upload is not allowed.`,
          );
        }

        // ----------------------------------------------------
        // 3. VALIDATE READ-ONLY COLUMNS
        // ----------------------------------------------------
        const normalize = (str: string) =>
          str
            .replace(/[\s\uFEFF\xA0]+/g, ' ')
            .trim()
            .toLowerCase();

        const rowProduct = getCellString('PRODUCT');
        const dbProduct = dbOrder.product?.name || '';

        if (rowProduct && normalize(rowProduct) !== normalize(dbProduct)) {
          throw new BadRequestException(
            `Row ${i}: Modifying read-only column 'PRODUCT' is not allowed. (Found: '${rowProduct}', Expected: '${dbProduct}')`,
          );
        }

        // Note: We skip OBD validation here because we used it to fetch the order.

        const rowTO = getCellString('TRANSFER ORDER');
        const dbTO = dbOrder.transferOrder || '';

        if (rowTO && normalize(rowTO) !== normalize(dbTO)) {
          throw new BadRequestException(
            `Row ${i}: Modifying read-only column 'TRANSFER ORDER' is not allowed. (Found: '${rowTO}', Expected: '${dbTO}')`,
          );
        }

        // ----------------------------------------------------
        // 4. RESOLVE MASTER TABLE ADDITIONS / DROPDOWNS
        // ----------------------------------------------------

        // Transporter
        let transporterId = dbOrder.transporterId;
        const rowTransporter = getCellString('TRANSPORTER');
        if (
          rowTransporter &&
          rowTransporter !== '' &&
          rowTransporter !== (dbOrder.transporter?.name || '')
        ) {
          let t = await tx.transporter.findFirst({
            where: { name: rowTransporter },
          });
          if (!t) {
            t = await tx.transporter.create({ data: { name: rowTransporter } });
          }
          transporterId = t.id;
        }

        // Pack Config
        let packConfigId = dbOrder.packConfigId;
        const rowPackConfig = getCellString('PACKING CONFIG');
        if (
          rowPackConfig &&
          rowPackConfig !== '' &&
          rowPackConfig !== (dbOrder.packConfig?.configName || '')
        ) {
          let p = await tx.packConfig.findFirst({
            where: { configName: rowPackConfig },
          });
          if (!p) {
            p = await tx.packConfig.create({
              data: { configName: rowPackConfig },
            });
          }
          packConfigId = p.id;
        }

        let assignedUserId = dbOrder.assignedUserId;
        const rowAssignedUser = getCellString('ASSIGNED USER');
        if (rowAssignedUser !== undefined) {
          if (
            rowAssignedUser === '' ||
            rowAssignedUser.toLowerCase() === 'unassigned' ||
            rowAssignedUser === '-'
          ) {
            assignedUserId = null;
          } else {
            const u = await tx.user.findFirst({
              where: {
                OR: [
                  { name: { equals: rowAssignedUser.trim(), mode: 'insensitive' } },
                  { email: { equals: rowAssignedUser.trim(), mode: 'insensitive' } },
                ],
                role: 'USER',
              },
            });
            if (!u) {
              throw new BadRequestException(
                `Row ${i}: No active USER-role account found named '${rowAssignedUser}' for Assigned User. Check spelling or the account's role.`,
              );
            }
            assignedUserId = u.id;
          }
        }

        // Issue Assigned User
        let issueAssignedUserId = dbOrder.issueAssignedUserId;
        const rowIssueUser =
          getCellString('ISSUE STAGE USER') ||
          getCellString('ISSUE ASSIGNED USER');
        if (rowIssueUser !== undefined) {
          if (
            rowIssueUser === '' ||
            rowIssueUser.toLowerCase() === 'unassigned' ||
            rowIssueUser === '-'
          ) {
            issueAssignedUserId = null;
          } else {
            const u = await tx.user.findFirst({
              where: {
                OR: [
                  { name: { equals: rowIssueUser.trim(), mode: 'insensitive' } },
                  { email: { equals: rowIssueUser.trim(), mode: 'insensitive' } },
                ],
                role: 'USER',
              },
            });
            if (!u) {
              throw new BadRequestException(
                `Row ${i}: No active USER-role account found named '${rowIssueUser}' for Issue Assigned User. Check spelling or the account's role.`,
              );
            }
            issueAssignedUserId = u.id;
          }
        }

        // Packing Assigned User
        let packingAssignedUserId = dbOrder.packingAssignedUserId;
        const rowPackingUser =
          getCellString('PACK STAGE USER') ||
          getCellString('PACKING ASSIGNED USER') ||
          getCellString('PACKING STAGE USER');
        if (rowPackingUser !== undefined) {
          if (
            rowPackingUser === '' ||
            rowPackingUser.toLowerCase() === 'unassigned' ||
            rowPackingUser === '-'
          ) {
            packingAssignedUserId = null;
          } else {
            const u = await tx.user.findFirst({
              where: {
                OR: [
                  { name: { equals: rowPackingUser.trim(), mode: 'insensitive' } },
                  { email: { equals: rowPackingUser.trim(), mode: 'insensitive' } },
                ],
                role: 'USER',
              },
            });
            if (!u) {
              throw new BadRequestException(
                `Row ${i}: No active USER-role account found named '${rowPackingUser}' for Packing Assigned User. Check spelling or the account's role.`,
              );
            }
            packingAssignedUserId = u.id;
          }
        }

        // ----------------------------------------------------
        // 5. PARSE FORMATTED DATA (Date, Boolean, Number)
        // ----------------------------------------------------

        // Payment Clearance
        const rowPayment = getCellString('PAYMENT CLEARANCE');
        let paymentClearance = dbOrder.paymentClearance;
        if (rowPayment) paymentClearance = rowPayment.toLowerCase() === 'yes';

        // Priority
        let priority = dbOrder.priority;
        const rowPriority = getCellString('PRIORITY');
        if (rowPriority && rowPriority !== '') {
          const p = parseInt(rowPriority, 10);
          if (!isNaN(p)) priority = p;
        }

        let skipIssueStage = dbOrder.skipIssueStage;
        let skipPackingStage = dbOrder.skipPackingStage;
        const rowSkipIssue = getCellString('SKIP ISSUE STAGE');
        const rowSkipPacking = getCellString('SKIP PACKING STAGE');

        if (rowSkipIssue !== undefined) {
          skipIssueStage = rowSkipIssue.toLowerCase() === 'yes';
        }
        if (rowSkipPacking !== undefined) {
          skipPackingStage = rowSkipPacking.toLowerCase() === 'yes';
        }

        // Delivery Date
        let deliveryDate = dbOrder.deliveryDate;
        const deliveryDateCell = colMap['DELIVERY DATE']
          ? row.getCell(colMap['DELIVERY DATE']).value
          : undefined;

        const normalizedExcelDate =
          normalizeExcelDeliveryDate(deliveryDateCell);

        if (normalizedExcelDate) {
          deliveryDate = normalizedExcelDate;
        }

        const rowFgLocation = getCellString('FG LOCATION');
        let fgLocationUpdateData: any = {};

        if (rowFgLocation !== undefined) {
          const dbFgStr = dbOrder.fgLocation
            ? typeof dbOrder.fgLocation === 'string'
              ? dbOrder.fgLocation
              : JSON.stringify(dbOrder.fgLocation)
            : '';
          const newFgStr = rowFgLocation;

          if (dbFgStr !== newFgStr) {
            fgLocationUpdateData.fgLocation =
              newFgStr === '' ? Prisma.DbNull : newFgStr;
            fgLocationUpdateData.FGUpdatedBy = user.name;
            fgLocationUpdateData.FGUpdatedDateTime = new Date();

            await tx.sO_Status_Stepper.updateMany({
              where: {
                salesOrderNumber: dbOrder.saleOrderNumber,
                status: 'WIP Storage',
              },
              data: {
                createdDateTime: new Date(),
                updatedBy: user.name,
              },
            });
          }
        }

        const safeString = (val: string | undefined, fallback: any) =>
          val !== undefined && val !== '' ? val : fallback;

        await tx.salesOrder.update({
          where: { id: dbOrder.id },
          data: {
            transporterId,
            packConfigId,
            assignedUserId,
            issueAssignedUserId,
            packingAssignedUserId,
            paymentClearance,
            priority,
            skipIssueStage,
            skipPackingStage,
            deliveryDate,
            plantCode: safeString(
              getCellString('PLANT CODE'),
              dbOrder.plantCode,
            ),
            specialRemarks: safeString(
              getCellString('SPECIAL REMARKS'),
              dbOrder.specialRemarks,
            ),
            additionalRemarks: safeString(
              getCellString('ADDITIONAL REMARKS'),
              (dbOrder as any).additionalRemarks,
            ),
            labelRemarks: safeString(
              getCellString('LABEL REMARKS'),
              dbOrder.labelRemarks,
            ),
            UpdatedBy: user.name,
            UpdatedDate: new Date(),
            ...fgLocationUpdateData,
            ...(issueAssignedUserId !== dbOrder.issueAssignedUserId && {
              IA_Time: new Date(),
            }),
            ...(packingAssignedUserId !== dbOrder.packingAssignedUserId && {
              PA_Time: new Date(),
            }),
          },
        });
      }

      return { message: 'Excel import processed successfully' };
    });
  }

  async bulkUpdatePriority(
    dto: { salesOrderIds: number[]; priority?: number | null },
    user: { name: string },
  ) {
    const { salesOrderIds, priority } = dto;
    const now = new Date();

    const orders = await this.prisma.salesOrder.findMany({
      where: { id: { in: salesOrderIds } },
      select: { id: true, status: true },
    });

    if (orders.length === 0) {
      throw new NotFoundException('No valid orders found for the provided IDs');
    }

    const validOrderIds = orders
      .filter((o) => o.status !== 'Dispatched')
      .map((o) => o.id);

    if (validOrderIds.length > 0) {
      await this.prisma.salesOrder.updateMany({
        where: { id: { in: validOrderIds } },
        data: {
          priority: priority ?? null,
          UpdatedBy: user.name,
          UpdatedDate: now,
        },
      });
    }

    return {
      message: 'Bulk priority update successful',
      updatedCount: validOrderIds.length,
      skippedCount: orders.length - validOrderIds.length,
    };
  }

  async getUsedCustomers() {
    const orders = await this.prisma.salesOrder.findMany({
      where: {
        OR: [{ customerId: { not: null } }],
      },
      select: {
        customer: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      distinct: ['customerId'],
    });

    return orders.map((order) => order.customer).filter(Boolean);
  }
}