import { Transform } from 'class-transformer';
import { IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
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
