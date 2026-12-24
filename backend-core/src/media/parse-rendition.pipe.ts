import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';

/**
 * Forme d'un nom de piste HLS : une hauteur suivie de `p` (SH-17, C2.2.3).
 *
 * Pas une liste fermée : une source plus basse que 360p produit une piste à sa propre
 * hauteur (`240p`). L'existence de la piste, elle, se vérifie dans le média.
 */
@Injectable()
export class ParseRenditionPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (!/^\d{1,4}p$/.test(value)) {
      throw new BadRequestException('Qualité vidéo inconnue');
    }
    return value;
  }
}
