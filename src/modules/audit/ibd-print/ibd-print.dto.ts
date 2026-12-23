import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  Equals,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateIf,
  IsDateString,
  Matches,
} from 'class-validator';
const MAX_POSTGRES_INT = 2147483647;

export class IbdPrintUploadIdDto {
  @ApiProperty({ minimum: 1, maximum: MAX_POSTGRES_INT })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_POSTGRES_INT)
  id!: number;
}

export class IbdPrintQueryDto {
  @ApiPropertyOptional({ default: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10000000)
  page = 1;

  @ApiPropertyOptional({ default: 10, maximum: 200 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit = 10;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({
    description: 'Exact Invoice No. in the upload (mobile details).',
  })
  @IsOptional()
  @IsString()
  invoiceNumber?: string;
  @ApiPropertyOptional({
    enum: ['ALL', 'PRINTED', 'NOT_PRINTED'],
    default: 'ALL',
  })
  @IsOptional()
  @IsIn(['ALL', 'PRINTED', 'NOT_PRINTED'])
  printFilter?: 'ALL' | 'PRINTED' | 'NOT_PRINTED';
}
export class IbdPrintUploadQueryDto extends IbdPrintQueryDto {
  @ApiPropertyOptional({
    example: '2026-12-03',
    description: 'Uploaded date in IST (YYYY-MM-DD).',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'uploadedDate must be in YYYY-MM-DD format.',
  })
  @IsDateString({ strict: true })
  uploadedDate?: string;

  @ApiPropertyOptional({
    enum: ['true'],
    description: 'Include per-invoice printed and total row counts.',
  })
  @IsOptional()
  @IsIn(['true'])
  includeInvoiceStatus?: string;
}

export class IbdPrintSelectionDto {
  @ApiPropertyOptional({
    type: [Number],
    description:
      'Row IDs from this upload. Omit or send an empty array to include every row.',
  })
  @ValidateIf((_object, value) => value !== undefined)
  @IsArray()
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(MAX_POSTGRES_INT, { each: true })
  rowIds?: number[];
}

export class IbdPrnPreviewDto extends IbdPrintSelectionDto {
  @ApiPropertyOptional({
    type: Number,
    default: 1,
    minimum: 1,
    maximum: 1,
    description: 'One label per saved row.',
  })
  @ValidateIf((_object, value) => value !== undefined)
  @Equals(1)
  quantity?: number;
}

export class IbdLanPrintDto extends IbdPrnPreviewDto {
  @ApiProperty({
    enum: ['ALL', 'SELECTED'],
    description:
      'ALL = one-time full-file print; SELECTED = selected rows print.',
  })
  @IsIn(['ALL', 'SELECTED'])
  mode!: 'ALL' | 'SELECTED';

  @ApiProperty({
    minimum: 1,
    maximum: MAX_POSTGRES_INT,
    description: 'Printer ID from GET /lookup/printers.',
  })
  @IsInt()
  @Min(1)
  @Max(MAX_POSTGRES_INT)
  printerId!: number;
}
