import {
  Body, Controller, Get, HttpCode, Param, ParseIntPipe, Patch, Post, Query, Req, UploadedFile, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Roles } from '../../auth/roles.decorator';
import { AuthRequest } from '../../auth/types/auth-request.type';
import { CreateLocationAuditDto, PreviewLocationAuditDto, ReassignLocationAuditDto } from './location-audit.dto';
import { LocationAuditService } from './location-audit.service';

const uploadFields = {
  file: {
    type: 'string',
    format: 'binary',
    description: 'Excel workbook with SO No, Bin Location, YD Number, and optional Operator ID.',
  },
  plantCode: { type: 'string', example: 'R107', description: 'Plant Code as saved in Location Master.' },
};

@ApiTags('Location Audit - Creation')
@ApiBearerAuth()
@Roles('ADMIN')
@Controller('location-audit')
export class LocationAuditController {
  constructor(private readonly service: LocationAuditService) {}

  @Post('preview')
  @HttpCode(200)
  @UseInterceptors(FileInterceptor('file', { limits: { files: 1 } }))
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: { type: 'object', required: ['file', 'plantCode'], properties: uploadFields } })
  @ApiOperation({
    summary: 'Preview Excel bins, expected SOs and suggested operators',
    description: 'Returns row errors and bin issues without saving. Assign or override operators using binOperators at release.',
  })
  @ApiResponse({ status: 200, description: 'canAssign means the rows and bins are valid. canRelease also requires valid Excel assignments for every bin.' })
  preview(@UploadedFile() file: Express.Multer.File | undefined, @Body() dto: PreviewLocationAuditDto) {
    return this.service.preview(file, dto);
  }

  @Post()
  @UseInterceptors(FileInterceptor('file', { limits: { files: 1 } }))
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: {
    type: 'object',
    required: ['file', 'plantCode', 'auditName'],
    properties: {
      ...uploadFields,
      auditName: { type: 'string', maxLength: 255, example: 'November Location Audit' },
      binOperators: {
        type: 'string',
        description: 'Optional JSON array of assignments. Web assignments override Excel assignments for the same bin.',
        example: '[{"storageBin":"31-D-32","operatorId":12}]',
      },
    },
  } })
  @ApiOperation({ summary: 'Release a Location Audit with one operator per bin' })
  @ApiResponse({ status: 201, description: 'ASSIGNED audit with its ID, audit number and totals.' })
  @ApiResponse({ status: 400, description: 'Invalid upload or bin assignments. Workbook validation errors appear in details.' })
  create(@UploadedFile() file: Express.Multer.File | undefined, @Body() dto: CreateLocationAuditDto, @Req() req: AuthRequest) {
    return this.service.create(file, dto, { id: Number(req.user.userId), name: req.user.name });
  }

  @Get('plants')
  @ApiOperation({ summary: 'List distinct Location Rack plant codes with optional search' })
  plants(@Query('search') search?: string) {
    return this.service.searchPlants(search);
  }

  @Get('operators')
  @ApiOperation({ summary: 'Search USER accounts and show Location Audit eligibility' })
  operators(@Query('search') search: string) {
    return this.service.searchOperators(search);
  }

  @Patch(':id/operator')
  @ApiOperation({ summary: 'Reassign all bins of an ASSIGNED Location Audit to one eligible operator' })
  @ApiResponse({ status: 200, description: 'All bins reassigned or already assigned to that operator.' })
  @ApiResponse({ status: 400, description: 'Invalid operator or missing module access.' })
  @ApiResponse({ status: 404, description: 'Audit not found.' })
  @ApiResponse({ status: 409, description: 'Audit is no longer ASSIGNED or has been downloaded.' })
  reassign(@Param('id', ParseIntPipe) id: number, @Body() dto: ReassignLocationAuditDto, @Req() req: AuthRequest) {
    return this.service.reassign(id, dto.operatorId, { userId: Number(req.user.userId), name: req.user.name });
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a Location Audit with bin assignments and expected SOs' })
  @ApiResponse({ status: 404, description: 'Audit not found.' })
  detail(@Param('id', ParseIntPipe) id: number) {
    return this.service.findOne(id);
  }
}
