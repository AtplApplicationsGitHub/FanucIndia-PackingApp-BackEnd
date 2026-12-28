import { Body, Controller, HttpCode, Param, ParseIntPipe, Patch, Post, Req, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Roles } from '../../auth/roles.decorator';
import { AuthRequest } from '../../auth/types/auth-request.type';
import { FourthAxisPreviewDto, ReleaseFourthAxisDto, ReassignFourthAxisDto } from './fourth-axis.dto';
import { FourthAxisService } from './fourth-axis.service';

const uploadFields = {
  file: { type: 'string', format: 'binary' },
  tagColumn: { type: 'integer', description: 'One-based Cat.No column index returned by the preview.' },
};

@ApiTags('4th Axis Audit')
@ApiBearerAuth()
@Roles('ADMIN')
@Controller('fourth-axis-audit')
export class FourthAxisController {
  constructor(private readonly service: FourthAxisService) {}

  @Post('preview')
  @HttpCode(200)
  @UseInterceptors(FileInterceptor('file', { limits: { files: 1 } }))
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: { type: 'object', required: ['file'], properties: uploadFields } })
  @ApiOperation({ summary: 'Read workbook headers or preview expected RFID tag counts by Cat.No' })
  preview(@UploadedFile() file: Express.Multer.File | undefined, @Body() dto: FourthAxisPreviewDto) {
    return this.service.preview(file, dto.tagColumn);
  }

  @Post()
  @UseInterceptors(FileInterceptor('file', { limits: { files: 1 } }))
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: {
    type: 'object', required: ['file', 'auditName', 'operatorId'],
    properties: { ...uploadFields, auditName: { type: 'string' }, operatorId: { type: 'integer' } },
  } })
  @ApiOperation({ summary: 'Release all active RFID tags for the selected catalogs to one eligible 4th Axis operator' })
  release(@UploadedFile() file: Express.Multer.File | undefined, @Body() dto: ReleaseFourthAxisDto, @Req() req: AuthRequest) {
    return this.service.release(file, dto, Number(req.user.userId), req.user.name);
  }

  @Patch(':id/operator')
  @ApiOperation({ summary: 'Reassign an ASSIGNED 4th Axis Audit to another eligible operator' })
  @ApiResponse({ status: 200, description: 'Audit reassigned or already assigned to that operator.' })
  @ApiResponse({ status: 400, description: 'Invalid operator or missing module access.' })
  @ApiResponse({ status: 404, description: 'Audit not found.' })
  @ApiResponse({ status: 409, description: 'Audit is no longer ASSIGNED or has been downloaded.' })
  reassign(@Param('id', ParseIntPipe) id: number, @Body() dto: ReassignFourthAxisDto, @Req() req: AuthRequest) {
    return this.service.reassign(id, dto.operatorId, { userId: Number(req.user.userId), name: req.user.name });
  }
}
