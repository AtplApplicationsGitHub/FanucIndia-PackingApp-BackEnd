import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  Equals,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class FreeStockPageDto {
  @ApiPropertyOptional({ default: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page = 1;

  @ApiPropertyOptional({ default: 25, maximum: 200 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit = 25;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(255)
  search?: string;
}

export class FreeStockPreviewActivityQueryDto {
  @ApiProperty({
    type: String,
    description: 'Comma-separated stock row IDs (up to 200).',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.split(',').map(Number) : undefined,
  )
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(2147483647, { each: true })
  stockItemIds!: number[];
}

export class FreeStockQueryDto extends FreeStockPageDto {
  @ApiPropertyOptional({
    description: 'Reservation owner Sales Zone ID. Omit for all zones.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  zoneId?: number;

  @ApiPropertyOptional({
    enum: ['ALL', '0_30', '31_90', 'OVER_90'],
    description:
      'Reserved calendar days in IST: 0–30 inclusive, 31–90 inclusive, or over 90.',
  })
  @IsOptional()
  @IsIn(['ALL', '0_30', '31_90', 'OVER_90'])
  reservedDays?: 'ALL' | '0_30' | '31_90' | 'OVER_90';

  @ApiPropertyOptional({ enum: ['ALL', 'OPEN', 'RESERVED', 'CLOSED'] })
  @IsOptional()
  @IsIn(['ALL', 'OPEN', 'RESERVED', 'CLOSED'])
  status?: string;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === 'true' ? true : value === 'false' ? false : value,
  )
  @IsBoolean()
  mine?: boolean;
}
export class FreeStockRecipientQueryDto {
  @ApiPropertyOptional({
    description: 'Search recipients by name or email.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  search?: string;
}
export class StockSnapshotDto {
  @ApiProperty({ description: 'Token returned by the preview for this file.' })
  @IsString()
  @MaxLength(1000)
  previewToken!: string;

  @ApiPropertyOptional({
    enum: ['true', 'false'],
    description:
      'Explicit approval to skip invalid rows. Existing matching stock is preserved.',
  })
  @IsOptional()
  @IsIn(['true', 'false'])
  skipInvalidRows?: string;

  @ApiProperty({ enum: ['true'] })
  @Equals('true', {
    message:
      'confirmFullSnapshot must be true: this file must contain the complete current SAP stock list.',
  })
  confirmFullSnapshot!: string;
}

export class FreeStockReservationLineDto {
  @ApiProperty()
  @IsString()
  @MaxLength(100)
  materialCode!: string;

  @ApiProperty({ oneOf: [{ type: 'string' }, { type: 'number' }] })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'number' ? String(value) : value,
  )
  @IsString()
  @MaxLength(32)
  qty!: string;

  @ApiProperty({ description: 'Required SO Number for this material request' })
  @IsString()
  @MaxLength(100)
  soNumber!: string;
}

export class FreeStockReservationOwnerDto {
  @ApiPropertyOptional({
    description: 'Sales user to reserve for. Omit to reserve for yourself.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2147483647)
  ownerId?: number;
}

export class ReserveFreeStockDto extends FreeStockReservationOwnerDto {
  @ApiProperty({ type: [FreeStockReservationLineDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => FreeStockReservationLineDto)
  lines!: FreeStockReservationLineDto[];
}

export class SelectedFreeStockReservationLineDto extends FreeStockReservationLineDto {
  @ApiProperty({
    description: 'ID of the exact stock row selected in the table.',
  })
  @IsInt()
  @Min(1)
  @Max(2147483647)
  stockItemId!: number;
}

export class SelectedFreeStockDto extends FreeStockReservationOwnerDto {
  @ApiProperty({ type: [SelectedFreeStockReservationLineDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => SelectedFreeStockReservationLineDto)
  lines!: SelectedFreeStockReservationLineDto[];
}

export class ConfirmSelectedFreeStockDto extends SelectedFreeStockDto {
  @ApiProperty({
    description: 'Signed preview token for these selected rows and quantities.',
  })
  @IsString()
  @MaxLength(1000)
  previewToken!: string;
}

export class ConfirmBulkFreeStockDto extends FreeStockReservationOwnerDto {
  @ApiProperty({
    description:
      'Signed token returned by the bulk preview; valid for 15 minutes.',
  })
  @IsString()
  @MaxLength(1000)
  previewToken!: string;
}

export class ReleaseFreeStockDto {
  @ApiProperty({ type: [Number] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayUnique()
  @IsInt({ each: true })
  @Min(1, { each: true })
  reservationIds!: number[];
}
export class TransferExpectedOwnerDto {
  @IsInt()
  @Min(1)
  reservationId!: number;

  @IsInt()
  @Min(1)
  ownerId!: number;
}
export class TransferFreeStockDto extends ReleaseFreeStockDto {
  @ApiProperty({
    description: 'Admin or Sales user who will receive these reservations.',
  })
  @IsInt()
  @Min(1)
  @Max(2147483647)
  recipientId!: number;

  @ApiPropertyOptional({
    type: [TransferExpectedOwnerDto],
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => TransferExpectedOwnerDto)
  expectedOwners?: TransferExpectedOwnerDto[];
}
export class FreeStockSoDto {
  @ApiProperty()
  @IsString()
  @MaxLength(100)
  soNumber!: string;
}
export class FreeStockSoDetailDto extends FreeStockPageDto {
  @ApiProperty()
  @IsString()
  @MaxLength(100)
  soNumber!: string;
}
