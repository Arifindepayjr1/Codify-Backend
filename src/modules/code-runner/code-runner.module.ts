import { Module } from '@nestjs/common';
import { QueueModule } from '../queue/queue.module';
import { CodeRunnerService } from './code-runner.service';
import { CodeRunnerController } from './code-runner.controller';
import { CodeRunnerProcessor } from './code-runner.processor';
import { RemoteRunnerClient } from './remote-runner.client';
import { PrismaService } from 'prisma/prisma.service';

@Module({
  imports: [QueueModule], 
  providers: [CodeRunnerService, CodeRunnerProcessor, RemoteRunnerClient, PrismaService],
  controllers: [CodeRunnerController],
})
export class CodeRunnerModule {}