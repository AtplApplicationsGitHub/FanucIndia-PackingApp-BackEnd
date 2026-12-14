import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayNotEmpty, IsArray, IsDateString, IsInt, IsOptional, IsString, Matches, Max, Min,
} from 'class-validator';

const MAX_INT = 2147483647;

export class RfidTagPageDto {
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
}

export class RfidTagQueryDto extends RfidTagPageDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({ description: 'First created date in IST (YYYY-MM-DD).' })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsDateString({ strict: true })
  fromDate?: string;

  @ApiPropertyOptional({ description: 'Last created date in IST (YYYY-MM-DD), inclusive.' })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsDateString({ strict: true })
  toDate?: string;
}

export class CreateRfidTagDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  displayText?: string;

  @ApiProperty({ example: 'A02B-0236-K813' })
  @IsString()
  @Matches(/\S/, { message: 'Tag Number is required.' })
  tagNumber!: string;
}

export class RfidTagImportDto {
  @ApiProperty({ enum: [1, 2] })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2)
  displayTextColumn!: number;

  @ApiProperty({ enum: [1, 2] })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2)
  tagNumberColumn!: number;

  @ApiPropertyOptional({ description: 'Pass a printer ID for Save & Print. Omit it for Save.' })
  @IsOptional()
  @Transform(({ value }) => {
    if (value == null || (typeof value === 'string' && !value.trim())) return undefined;
    return typeof value === 'string' ? Number(value) : value;
  })
  @IsInt()
  @Min(1)
  @Max(MAX_INT)
  printerId?: number;
}

export class RfidTagSelectionDto {
  @ApiProperty({ type: [Number] })
  @IsArray()
  @ArrayNotEmpty()
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(MAX_INT, { each: true })
  rowIds!: number[];
}

export class RfidTagPrintDto extends RfidTagSelectionDto {
  @ApiProperty()
  @IsInt()
  @Min(1)
  @Max(MAX_INT)
  printerId!: number;
}
