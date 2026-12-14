import { Module } from '@nestjs/common';
import { SftpModule } from '../../sftp/sftp.module';
import { RfidTagPrintController } from './rfid-tag-print.controller';
import { RfidTagLabelService } from './rfid-tag-print-label.service';
import { RfidTagPrintService } from './rfid-tag-print.service';

@Module({
  imports: [SftpModule],
  controllers: [RfidTagPrintController],
  providers: [RfidTagPrintService, RfidTagLabelService],
})
export class RfidTagPrintModule {}
