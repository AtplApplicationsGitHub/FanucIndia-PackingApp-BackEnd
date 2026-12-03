import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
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
const MAX_ZPL_QUANTITY = 99999999;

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
    maximum: MAX_ZPL_QUANTITY,
    description: 'Copies per selected Excel row.',
  })
  @ValidateIf((_object, value) => value !== undefined)
  @IsInt()
  @Min(1)
  @Max(MAX_ZPL_QUANTITY)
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
