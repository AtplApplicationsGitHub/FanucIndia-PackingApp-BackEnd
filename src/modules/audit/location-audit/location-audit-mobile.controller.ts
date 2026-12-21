import { RequireAuditModule } from '../shared/audit-module-access.guard';
import { AUDIT_TYPE } from '../shared/audit.constants';
import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import { IsArray, IsISO8601, IsOptional, IsString, IsUUID, Matches, MaxLength } from 'class-validator';
import { AuthRequest } from '../../auth/types/auth-request.type';
import { Roles } from '../../auth/roles.decorator';
import { readAuditDownloadOwner } from '../shared/audit-download-owner';
import { LocationAuditMobileService } from './location-audit-mobile.service';

class StartLocationRackDto {
  @IsString()
  @Matches(/^[A-Za-z0-9]+$/)
  masterBarcode!: string;

  @IsISO8601({ strict: true })
  startedAt!: string;
}

class SubmitLocationBinDto {
  @IsOptional()
  @IsISO8601({ strict: true })
  startedAt?: string | null;

  @ApiProperty({ example: '111111111111111' })
  @IsString()
  @Matches(/^[A-Za-z0-9]+$/)
  masterBarcode!: string;

  @ApiProperty({ example: '97b6e547-217b-4aca-b5be-0fc984a20db9' })
  @IsUUID('4')
  submissionId!: string;

  @ApiProperty({ type: [String], example: ['5334', 'YD24006-26'] })
  @IsArray()
  @IsString({ each: true })
  @MaxLength(255, { each: true })
  @Matches(/^[^\x00-\x1f\x7f]*\S[^\x00-\x1f\x7f]*$/, { each: true })
  codes!: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @MaxLength(255, { each: true })
  @Matches(/^[^\x00-\x1f\x7f]*\S[^\x00-\x1f\x7f]*$/, { each: true })
  manualCodes?: string[];
}

@ApiTags('Location Audit - Handheld')
@ApiBearerAuth()
@ApiHeader({
  name: 'X-Audit-Device-Id',
  description: 'Device and server identifier. Required for downloads and for uploading work from claimed bins.',
})
@Roles('USER')
@RequireAuditModule(AUDIT_TYPE.LOCATION_AUDIT)
@Controller('location-audit/mobile')
export class LocationAuditMobileController {
  constructor(private readonly mobile: LocationAuditMobileService) {}

  @Get('my-tasks')
  @ApiOperation({ summary: 'List audits with pending bins assigned to the signed-in operator' })
  myTasks(@Req() req: AuthRequest) {
    return this.mobile.myTasks(Number(req.user.userId), readAuditDownloadOwner(req.headers['x-audit-device-id']));
  }

  @Get(':id')
  @ApiOperation({ summary: 'Download assigned bins and expected orders. First download locks audit deletion.' })
  download(@Param('id', ParseIntPipe) id: number, @Req() req: AuthRequest) {
    return this.mobile.download(id, Number(req.user.userId), readAuditDownloadOwner(req.headers['x-audit-device-id']));
  }

  @Post(':id/racks/start')
  @HttpCode(200)
  startRack(@Param('id', ParseIntPipe) id: number, @Body() dto: StartLocationRackDto, @Req() req: AuthRequest) {
    return this.mobile.startRack(id, Number(req.user.userId), readAuditDownloadOwner(req.headers['x-audit-device-id']), dto);
  }

  @Post(':id/racks/submit')
  @HttpCode(200)
  @ApiOperation({ summary: 'Submit all pending assigned levels of a rack in one transaction.' })
  submitRack(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: SubmitLocationBinDto,
    @Req() req: AuthRequest,
  ) {
    return this.mobile.submitRack(id, Number(req.user.userId), readAuditDownloadOwner(req.headers['x-audit-device-id']), dto);
  }

  @Post(':id/bins/:binId/submit')
  @HttpCode(200)
  @ApiOperation({ summary: 'Submit a completed bin. Retry with the same submission ID and scan codes.' })
  submit(
    @Param('id', ParseIntPipe) id: number,
    @Param('binId', ParseIntPipe) binId: number,
    @Body() dto: SubmitLocationBinDto,
    @Req() req: AuthRequest,
  ) {
    return this.mobile.submit(id, binId, Number(req.user.userId), readAuditDownloadOwner(req.headers['x-audit-device-id']), dto);
  }
}
