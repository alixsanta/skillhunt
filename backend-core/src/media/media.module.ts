import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Media } from './media.entity';
import { MediaService } from './media.service';
import { MediaPlaybackService } from './media-playback.service';
import { MediaController } from './media.controller';
import { MediaQueue } from './media.queue';
import { MediaTranscodeListener } from './media.listener';
import { MediaSweeper } from './media.sweeper';
import { MediaReconciler } from './media.reconciler';
import { StorageModule } from '../storage/storage.module';
import { User } from '../users/user.entity';

/** Module média (EP04). Le stockage objet est injecté par son port, jamais construit ici. */
@Module({
  imports: [TypeOrmModule.forFeature([Media, User]), StorageModule],
  controllers: [MediaController],
  providers: [
    MediaService,
    MediaPlaybackService,
    MediaQueue,
    MediaTranscodeListener,
    MediaSweeper,
    MediaReconciler,
  ],
  exports: [MediaService, MediaQueue],
})
export class MediaModule {}
