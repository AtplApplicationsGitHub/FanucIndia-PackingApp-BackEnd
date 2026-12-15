import { Body, Controller, HttpCode, Post, Req, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from '../../auth/roles.decorator';
import { AuthRequest } from '../../auth/types/auth-request.type';
import { FourthAxisPreviewDto, ReleaseFourthAxisDto } from './fourth-axis.dto';
import { FourthAxisService } from './fourth-axis.service';

const uploadFields = {
  file: { type: 'string', format: 'binary' },
  tagColumn: { type: 'integer', description: 'One-based index returned by the preview.' },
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
  @ApiOperation({ summary: 'Read workbook headers or preview the selected Tag Number column' })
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
  @ApiOperation({ summary: 'Release the workbook tags to one eligible 4th Axis operator' })
  release(@UploadedFile() file: Express.Multer.File | undefined, @Body() dto: ReleaseFourthAxisDto, @Req() req: AuthRequest) {
    return this.service.release(file, dto, Number(req.user.userId), req.user.name);
  }
}
