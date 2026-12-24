import {
  BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, ParseIntPipe, Post,
  Query, Req, UploadedFile, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { extname } from 'node:path';
import { Roles } from '../../auth/roles.decorator';
import { AuthRequest } from '../../auth/types/auth-request.type';
import {
  CreateRfidTagDto, RfidTagImportDto, RfidTagPageDto, RfidTagPrintDto, RfidTagQueryDto, RfidTagSelectionDto,
} from './rfid-tag-print.dto';
import { RfidTagLabelService } from './rfid-tag-print-label.service';
import { RfidTagPrintService } from './rfid-tag-print.service';

const RfidWorkbook = FileInterceptor('file', {
  limits: { files: 1, fileSize: 10 * 1024 * 1024 },
  fileFilter: (_request, file, callback) => {
    if (extname(file.originalname).toLowerCase() !== '.xlsx') {
      return callback(new BadRequestException('Only .xlsx files are supported.'), false);
    }
    callback(null, true);
  },
});
const workbookField = { type: 'string', format: 'binary' };

function workbookBuffer(file?: Express.Multer.File) {
  if (!file?.buffer?.length) throw new BadRequestException('Upload an .xlsx workbook in the file field.');
  return file.buffer;
}

@ApiTags('RFID Tag Print')
@ApiBearerAuth()
@Roles('ADMIN')
@Controller('rfid-tag-print')
export class RfidTagPrintController {
  constructor(private readonly tags: RfidTagPrintService, private readonly labels: RfidTagLabelService) {}

  @Get()
  @ApiOperation({ summary: 'List tags newest first, with text search and created dates in IST' })
  list(@Query() query: RfidTagQueryDto) {
    return this.tags.list(query);
  }

  @Post()
  @ApiOperation({ summary: 'Add one RFID tag record' })
  create(@Body() dto: CreateRfidTagDto, @Req() req: AuthRequest) {
    return this.tags.create(dto, req.user.name);
  }

  @Post('import/preview')
  @HttpCode(200)
  @UseInterceptors(RfidWorkbook)
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: { type: 'object', required: ['file'], properties: { file: workbookField } } })
  @ApiOperation({ summary: 'Read headers and sample rows without saving' })
  previewImport(@UploadedFile() file?: Express.Multer.File) {
    return this.tags.previewImport(workbookBuffer(file));
  }

  @Post('import')
  @UseInterceptors(RfidWorkbook)
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: {
    type: 'object',
    required: ['file', 'displayTextColumn', 'tagNumberColumn'],
    properties: {
      file: workbookField,
      displayTextColumn: { type: 'integer', enum: [1, 2] },
      tagNumberColumn: { type: 'integer', enum: [1, 2] },
      printerId: { type: 'integer', description: 'Omit for Save. Include for Save & Print.' },
    },
  } })
  @ApiOperation({
    summary: 'Save mapped rows or Save & Print',
    description: 'Send the same workbook again with the chosen column indices. Imported rows stay saved if dispatch fails.',
  })
  async import(@UploadedFile() file: Express.Multer.File | undefined, @Body() dto: RfidTagImportDto, @Req() req: AuthRequest) {
    const buffer = workbookBuffer(file);
    const printer = dto.printerId === undefined ? null : await this.labels.printer(dto.printerId);
    const saved = await this.tags.import(buffer, dto, req.user.name);
    if (!printer) return { ...saved, print: null };

    try {
      const print = await this.labels.print(saved.rowIds, printer, req.user.name);
      return { ...saved, print };
    } catch {
      return {
        ...saved,
        print: { status: 'FAILED', message: 'Rows were saved, but the print job could not start. Print the saved rows from the list.' },
      };
    }
  }

  @Post('prn-preview')
  @HttpCode(200)
  @ApiOperation({ summary: 'Render the SFTP PRN without connecting to a printer' })
  preview(@Body() dto: RfidTagSelectionDto) {
    return this.labels.preview(dto.rowIds);
  }

  @Post('print')
  @HttpCode(200)
  @ApiOperation({ summary: 'Send one label per selected row to a Printers Master LAN printer' })
  async print(@Body() dto: RfidTagPrintDto, @Req() req: AuthRequest) {
    const printer = await this.labels.printer(dto.printerId);
    return this.labels.print(dto.rowIds, printer, req.user.name);
  }

  @Delete()
  @HttpCode(200)
  @ApiOperation({ summary: 'Remove one or more RFID print records from the active list' })
  remove(@Body() dto: RfidTagSelectionDto, @Req() req: AuthRequest) {
    return this.tags.remove(dto.rowIds, req.user.name);
  }

  @Get(':id/logs')
  @ApiOperation({ summary: 'List print attempts for one tag record' })
  logs(@Param('id', ParseIntPipe) id: number, @Query() query: RfidTagPageDto) {
    if (id < 1 || id > 2147483647) throw new BadRequestException('Invalid RFID tag record ID.');
    return this.tags.logs(id, query);
  }
}
