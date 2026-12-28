import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { IsArray, IsISO8601, IsNotEmpty, IsOptional, IsString, IsUUID, Matches, MaxLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { Roles } from '../../auth/roles.decorator';
import { AuthRequest } from '../../auth/types/auth-request.type';
import { readAuditDownloadOwner } from '../shared/audit-download-owner';
import { RequireAuditModule } from '../shared/audit-module-access.guard';
import { AUDIT_TYPE } from '../shared/audit.constants';
import { FourthAxisMobileService } from './fourth-axis-mobile.service';

class FourthAxisStartDto {
  @IsISO8601({ strict: true })
  startedAt!: string;
}

class FourthAxisCatalogReadsDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  tagNumber!: string;

  @IsArray()
  @IsString({ each: true })
  @MaxLength(255, { each: true })
  @Matches(/^[^\x00-\x1F\x7F]*\S[^\x00-\x1F\x7F]*$/, { each: true })
  codes!: string[];
}

class FourthAxisSubmitDto {
  @IsOptional()
  @IsISO8601({ strict: true })
  startedAt?: string | null;

  @IsUUID('4')
  submissionId!: string;

  @IsArray()
  @IsString({ each: true })
  @MaxLength(255, { each: true })
  @Matches(/^[^\x00-\x1F\x7F]*\S[^\x00-\x1F\x7F]*$/, { each: true })
  codes!: string[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FourthAxisCatalogReadsDto)
  catalogReads?: FourthAxisCatalogReadsDto[];
}

@ApiTags('4th Axis Audit - Handheld')
@ApiBearerAuth()
@ApiHeader({ name: 'X-Audit-Device-Id', description: 'Handheld and server identifier.' })
@Roles('USER')
@RequireAuditModule(AUDIT_TYPE.FREE_STOCK)
@Controller('fourth-axis-audit/mobile')
export class FourthAxisMobileController {
  constructor(private readonly service: FourthAxisMobileService) {}

  @Get('my-tasks')
  tasks(@Req() req: AuthRequest) {
    return this.service.myTasks(Number(req.user.userId), readAuditDownloadOwner(req.headers['x-audit-device-id']));
  }

  @Get(':id')
  download(@Param('id', ParseIntPipe) id: number, @Req() req: AuthRequest) {
    return this.service.download(id, Number(req.user.userId), readAuditDownloadOwner(req.headers['x-audit-device-id']));
  }

  @Post(':id/start')
  @HttpCode(200)
  start(@Param('id', ParseIntPipe) id: number, @Body() dto: FourthAxisStartDto, @Req() req: AuthRequest) {
    return this.service.start(id, Number(req.user.userId), readAuditDownloadOwner(req.headers['x-audit-device-id']), dto.startedAt);
  }

  @Post(':id/submit')
  @HttpCode(200)
  submit(@Param('id', ParseIntPipe) id: number, @Body() dto: FourthAxisSubmitDto, @Req() req: AuthRequest) {
    return this.service.submit(id, Number(req.user.userId), readAuditDownloadOwner(req.headers['x-audit-device-id']), dto.submissionId, dto.codes, dto.startedAt, dto.catalogReads);
  }
}
