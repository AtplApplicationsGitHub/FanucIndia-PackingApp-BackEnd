import { Transform, Type } from 'class-transformer';
import { IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class FourthAxisPreviewDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(16384)
  tagColumn?: number;
}

export class ReleaseFourthAxisDto extends FourthAxisPreviewDto {
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  auditName!: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2147483647)
  operatorId!: number;
}

export class ReassignFourthAxisDto {
  @IsInt()
  @Min(1)
  @Max(2147483647)
  operatorId!: number;
}
