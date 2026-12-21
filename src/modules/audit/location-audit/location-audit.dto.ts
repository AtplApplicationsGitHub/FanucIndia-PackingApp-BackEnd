import { Transform } from 'class-transformer';
import { IsInt, IsNotEmpty, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { cleanText } from '../shared/audit-excel.util';

const clean = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? cleanText(value) : value;

export class PreviewLocationAuditDto {
  @Transform(clean)
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  @Matches(/^[^\x00-\x1F\x7F]+$/)
  plantCode!: string;
}

export class CreateLocationAuditDto extends PreviewLocationAuditDto {
  @Transform(clean)
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  @Matches(/^[^\x00-\x1F\x7F]+$/)
  auditName!: string;

  @IsOptional()
  @IsString()
  binOperators?: string;
}

export class ReassignLocationAuditDto {
  @IsInt()
  @Min(1)
  @Max(2147483647)
  operatorId!: number;
}
