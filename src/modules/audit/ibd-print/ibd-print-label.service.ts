import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { createConnection, isIP } from 'node:net';
import { posix } from 'node:path';
import { PrismaService } from '../../../prisma.service';
import { SftpService } from '../../sftp/sftp.service';
import { IbdLanPrintDto, IbdPrnPreviewDto } from './ibd-print.dto';
import { encodeIbdPrn, renderIbdPrn } from './ibd-print-prn';
import { IbdPrintService, type IbdPrintLog } from './ibd-print.service';
const PRINTER_PORT = 9100;
const PRINTER_TIMEOUT_MS = 5000;
class IbdSendError extends BadGatewayException {
  constructor(
    message: string,
    readonly mayHaveSent: boolean,
  ) {
    super(message);
  }
}

@Injectable()
export class IbdPrintLabelService {
  constructor(
    private readonly uploads: IbdPrintService,
    private readonly prisma: PrismaService,
    private readonly sftp: SftpService,
  ) {}

  async preview(uploadId: number, dto: IbdPrnPreviewDto = {}) {
    const { rowIds: _rowIds, payload: _payload, ...job } = await this.buildJob(uploadId, dto);

    return job;
  }

  async print(
    uploadId: number,
    dto: IbdLanPrintDto,
    userId: number,
    userName: string,
  ) {
    if (dto.mode === 'ALL') {
      if (dto.rowIds !== undefined) {
        throw new BadRequestException('ALL must not include rowIds.');
      }
    } else if (dto.mode === 'SELECTED') {
      if (!Array.isArray(dto.rowIds) || !dto.rowIds.length) {
        throw new BadRequestException('Select at least one row to print.');
      }
    } else {
      throw new BadRequestException('A valid print mode is required.');
    }

    const printer = await this.prisma.printer.findUnique({
      where: { id: dto.printerId },
      select: { id: true, name: true },
    });

    if (!printer) {
      throw new NotFoundException('Printer was not found in Printers Master.');
    }

    const host = printer.name.trim();

    if (!isIP(host)) {
      throw new BadRequestException(
        'The selected printer must have an IP address in Printers Master.',
      );
    }

    const { prn: _prn, payload, rowIds, ...job } = await this.buildJob(uploadId, dto);

    const log: IbdPrintLog = {
      jobId: randomUUID(),
      printedById: userId,
      printedBy: userName,
      attemptedAt: new Date().toISOString(),
      printedAt: null,
      mode: dto.mode,
      printerId: printer.id,
      quantity: job.quantity,
      status: 'PENDING',
    };

    await this.uploads.beginPrint(uploadId, rowIds, log);

    try {
      await this.send(host, payload);
    } catch (error) {
      const status =
        error instanceof IbdSendError && !error.mayHaveSent
          ? 'FAILED'
          : 'UNKNOWN';

      try {
        await this.uploads.finishPrint(
          uploadId,
          rowIds,
          log,
          status,
          error instanceof Error ? error.message : 'Printer connection failed.',
        );
      } catch {
        throw new ServiceUnavailableException(
          `Print status could not be saved. Verify printer before retrying. Job: ${log.jobId}`,
        );
      }

      if (status === 'UNKNOWN') {
        throw new BadGatewayException(
          `Print delivery is uncertain. Verify the printer before reprinting. Job: ${log.jobId}`,
        );
      }

      throw error;
    }

    try {
      await this.uploads.finishPrint(uploadId, rowIds, log, 'SENT');
    } catch {
      throw new ServiceUnavailableException(
        `PRN was sent but the log could not be finalized. Verify printer before retrying. Job: ${log.jobId}`,
      );
    }

    return {
      ...job,
      jobId: log.jobId,
      printerId: printer.id,
      status: 'SENT',
      message: 'The PRN payload was sent to the LAN printer.',
    };
  }

  private async buildJob(
    uploadId: number,
    { rowIds }: IbdPrnPreviewDto,
  ) {
    const quantity = 1;
    const { data } = await this.uploads.printData(uploadId, rowIds);
    if (!data.length)
      throw new BadRequestException('This upload has no rows to print.');

    const path = posix.join(
      process.env.PRN_FILE_PATH || 'uploads/fanuc/prn-files/',
      'Scantech RFID_100X150.prn',
    );
    let template: Buffer;
    try {
      template = await this.sftp.getBuffer(path);
    } catch {
      throw new ServiceUnavailableException(
        `Could not read the IBD Print template from SFTP at ${path}.`,
      );
    }

    const prn = renderIbdPrn(template.toString('utf8'), data, quantity);
    const payload = encodeIbdPrn(prn);

    return {
      uploadId,
      rowIds: data.map((row) => row.id),
      rowCount: data.length,
      quantity,
      totalLabels: data.length * quantity,
      prn,
      payload,
    };
  }

  private send(host: string, payload: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = createConnection({
        host,
        port: PRINTER_PORT,
      });

      let connected = false;
      let settled = false;

      const fail = (message: string) => {
        if (settled) return;

        settled = true;
        socket.destroy();

        reject(new IbdSendError(message, connected));
      };

      socket.setTimeout(PRINTER_TIMEOUT_MS);

      socket.once('connect', () => {
        connected = true;
        socket.end(payload);
      });

      socket.once('finish', () => {
        if (settled) return;

        settled = true;
        socket.destroy();
        resolve();
      });

      socket.once('error', () => fail('The LAN printer connection failed.'));

      socket.once('close', () =>
        fail('The LAN printer connection closed before the job was sent.'),
      );

      socket.once('timeout', () =>
        fail('The LAN printer connection timed out.'),
      );
    });
  }
}
