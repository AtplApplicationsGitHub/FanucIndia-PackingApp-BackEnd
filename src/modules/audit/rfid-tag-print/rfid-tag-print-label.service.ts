import {
  BadRequestException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { createConnection, isIP } from 'node:net';
import { posix } from 'node:path';
import { PrismaService } from '../../../prisma.service';
import { SftpService } from '../../sftp/sftp.service';
import { encodeRfidPrn, renderRfidPrn, RFID_PREVIEW_MARKER } from './rfid-tag-print.prn';

class PrinterConnectionError extends Error {
  constructor(
    message: string,
    readonly mayHaveSent: boolean,
  ) {
    super(message);
  }
}

@Injectable()
export class RfidTagLabelService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sftp: SftpService,
  ) {}

  async preview(rowIds: number[]) {
    const rows = await this.rows(rowIds);
    const template = await this.template();
    const prn = renderRfidPrn(template, rows);
    // Preview must reject the same unsupported characters as physical printing.
    encodeRfidPrn(prn);
    return {
      prn,
      quantity: 1,
      totalLabels: rows.length,
    };
  }

  async printer(printerId: number) {
    const printer = await this.prisma.printer.findUnique({
      where: { id: printerId },
      select: { id: true, name: true },
    });
    if (!printer)
      throw new NotFoundException('Printer was not found in Printers Master.');
    const host = printer.name.trim();
    if (!isIP(host))
      throw new BadRequestException(
        'The selected printer must have an IP address in Printers Master.',
      );
    return { id: printer.id, host };
  }

  async print(
    rowIds: number[],
    printer: { id: number; host: string },
    printedBy: string,
  ) {
    const jobId = randomUUID();
    const quantity = 1;
    const attemptedAt = new Date();
    const ids = [...new Set(rowIds)].sort((a, b) => a - b);
    if (!ids.length) throw new BadRequestException('Select at least one RFID tag to print.');
    const rows = await this.prisma.$transaction(async (tx) => {
      // Serialize print-job creation with deletion of the same rows.
      await tx.$queryRaw`
        SELECT id FROM "RfidTagPrintRow"
        WHERE id IN (${Prisma.join(ids)}) AND "deletedAt" IS NULL
        ORDER BY id FOR UPDATE
      `;
      const selected = await this.rows(rowIds, tx);
      await tx.rfidTagPrintLog.createMany({
        data: selected.map(({ id: rowId }) => ({
          jobId,
          rowId,
          printerId: printer.id,
          printedBy,
          quantity,
          attemptedAt,
        })),
      });
      return selected;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 60000 });
    const response = {
      jobId,
      printerId: printer.id,
      quantity,
      totalLabels: rows.length,
    };

    let status: 'SENT' | 'FAILED' | 'UNKNOWN' = 'SENT';
    let error: string | null = null;
    try {
      const template = await this.template();
      if (template.includes(RFID_PREVIEW_MARKER)) {
        throw new ServiceUnavailableException(
          'The preview PRN is installed. Upload the vendor RFID PRN before printing.',
        );
      }
      await this.send(printer.host, encodeRfidPrn(renderRfidPrn(template, rows)));
    } catch (cause) {
      status =
        cause instanceof PrinterConnectionError && cause.mayHaveSent
          ? 'UNKNOWN'
          : 'FAILED';
      error = cause instanceof Error ? cause.message : 'Print attempt failed.';
    }

    try {
      await this.prisma.rfidTagPrintLog.updateMany({
        where: { jobId },
        data: { status, error, completedAt: new Date() },
      });
    } catch {
      return {
        ...response,
        status: 'UNKNOWN' as const,
        message:
          'The log could not be finalized. Check the printer before reprinting.',
      };
    }
    return {
      ...response,
      status,
      error,
      message:
        status === 'SENT'
          ? 'The PRN was sent. Physical printing and RFID encoding are unconfirmed.'
          : status === 'UNKNOWN'
            ? 'Delivery is uncertain. Check the printer before reprinting.'
            : error,
    };
  }

  private async rows(
    rowIds: number[],
    db: Pick<Prisma.TransactionClient, 'rfidTagPrintRow'> = this.prisma,
  ) {
    const ids = [...new Set(rowIds)];
    if (!ids.length)
      throw new BadRequestException('Select at least one RFID tag to print.');
    const rows = await db.rfidTagPrintRow.findMany({
      where: { id: { in: ids }, deletedAt: null },
      select: { id: true, displayText: true, tagNumber: true, tagId: true },
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    return ids.map((id) => {
      const row = byId.get(id);
      if (!row)
        throw new NotFoundException(
          'RFID tag record ' + id + ' was not found.',
        );
      return row;
    });
  }

  private async template() {
    const path = posix.join(
      process.env.PRN_FILE_PATH || 'uploads/fanuc/prn-files/',
      'Scantech RFID_100X30.prn',
    );
    try {
      return (await this.sftp.getBuffer(path)).toString('utf8');
    } catch {
      throw new ServiceUnavailableException(
        'Could not read the RFID PRN template from SFTP at ' + path + '.',
      );
    }
  }

  private send(host: string, prn: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = createConnection({ host, port: 9100 });
      let connected = false;
      let settled = false;
      const fail = (message: string) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new PrinterConnectionError(message, connected));
      };
      socket.setTimeout(5000);
      socket.once('connect', () => {
        connected = true;
        socket.end(prn);
      });
      socket.once('finish', () => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve();
      });
      socket.once('error', () => fail('The LAN printer connection failed.'));
      socket.once('close', () =>
        fail('The LAN printer connection closed before dispatch completed.'),
      );
      socket.once('timeout', () =>
        fail('The LAN printer connection timed out.'),
      );
    });
  }
}
