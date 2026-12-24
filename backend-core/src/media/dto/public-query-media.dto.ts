import { PickType } from '@nestjs/swagger';
import { QueryMediaDto } from './query-media.dto';

/**
 * Pagination du portfolio vu par un recruteur (SH-17).
 *
 * `status` est VOLONTAIREMENT absent : `READY` est imposé par le service, jamais dérivé
 * d'une entrée client (C2.2.3). Avec le ValidationPipe global (`forbidNonWhitelisted`),
 * `?status=FAILED` est rejeté en 400. Ne PAS réutiliser `QueryMediaDto` ici.
 */
export class PublicQueryMediaDto extends PickType(QueryMediaDto, ['page', 'limit'] as const) {}
