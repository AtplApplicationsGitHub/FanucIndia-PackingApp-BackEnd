import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  BadRequestException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { randomUUID } from 'crypto';
import { mkdtemp, unlink, rmdir } from 'fs/promises';
import { tmpdir } from 'os';
import { extname, join } from 'path';
import { Request, Response } from 'express';
import { finalize, Observable } from 'rxjs';

interface FreeStockUploadContext {
  directory: string;
  filename: string;
  path: string;
}

const uploads = new WeakMap<Request, FreeStockUploadContext>();

const logger = new Logger('FreeStockUploadInterceptor');

export function getFreeStockUploadPath(
  request: Request,
): string {
  const upload = uploads.get(request);

  if (!upload) {
    throw new BadRequestException(
      'A non-empty .xlsx file is required.',
    );
  }

  return upload.path;
}

const Upload = FileInterceptor('file', {
  storage: diskStorage({
    destination: (request, _file, callback) => {
      const upload = uploads.get(request);

      if (!upload) {
        return callback(
          new InternalServerErrorException(
            'Upload directory is unavailable.',
          ),
          '',
        );
      }

      callback(null, upload.directory);
    },

    filename: (request, _file, callback) => {
      const upload = uploads.get(request);

      if (!upload) {
        return callback(
          new InternalServerErrorException(
            'Upload filename is unavailable.',
          ),
          '',
        );
      }

      callback(null, upload.filename);
    },
  }),

  limits: { files: 1 },

  fileFilter: (_request, file, callback) => {
    if (extname(file.originalname).toLowerCase() !== '.xlsx') {
      return callback(
        new BadRequestException(
          'Only .xlsx files are supported.',
        ),
        false,
      );
    }

    callback(null, true);
  },
});

@Injectable()
export class FreeStockUploadInterceptor
  extends Upload
  implements NestInterceptor
{
  async intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Promise<Observable<unknown>> {
    const request = context
      .switchToHttp()
      .getRequest<Request>();

    const response = context
      .switchToHttp()
      .getResponse<Response>();

    request.setTimeout(300000);
    response.setTimeout(300000);

    const filename = `fanuc-free-stock-${randomUUID()}.xlsx`;

    const directory = await mkdtemp(
      join(tmpdir(), 'fanuc-free-stock-'),
    );

    const filePath = join(directory, filename);

    uploads.set(request, {
      directory,
      filename,
      path: filePath,
    });

    const cleanup = async () => {
      uploads.delete(request);

      await unlink(filePath).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') {
            logger.warn(
              'Failed to delete temporary Free Stock file.',
            );
          }
        },
      );

      await rmdir(directory).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') {
            logger.warn(
              'Failed to remove temporary Free Stock directory.',
            );
          }
        },
      );
    };

    try {
      const stream = (await super.intercept(
        context,
        next,
      )) as Observable<unknown>;

      return stream.pipe(
        finalize(() => {
          void cleanup();
        }),
      );
    } catch (error) {
      await cleanup();
      throw error;
    }
  }
}