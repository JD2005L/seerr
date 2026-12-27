import TheMovieDb from '@server/api/themoviedb';
import { MediaStatus, MediaType } from '@server/constants/media';
import Media from '@server/entity/Media';
import { joinableFor } from '@server/lib/joinedRequest'; // Levac fork
import logger from '@server/logger';
import { mapCollection } from '@server/models/Collection';
import { Router } from 'express';

const collectionRoutes = Router();

collectionRoutes.get<{ id: string }>('/:id', async (req, res, next) => {
  const tmdb = new TheMovieDb();

  try {
    const collection = await tmdb.getCollection({
      collectionId: Number(req.params.id),
      language: (req.query.language as string) ?? req.locale,
    });

    const media = await Media.getRelatedMedia(
      req.user,
      collection.parts.map((part) => ({
        tmdbId: part.id,
        mediaType: MediaType.MOVIE,
      })),
      { includeActiveRequest: true }
    );

    // Levac fork: what others asked for that this person can ask for too
    if (req.user) {
      for (const part of media) {
        if (
          ![MediaStatus.PENDING, MediaStatus.PROCESSING].includes(part.status)
        )
          continue;
        const full = await Media.getMedia(part.tmdbId, part.mediaType);
        if (full) Object.assign(part, await joinableFor(full, req.user));
      }
    }

    return res.status(200).json(mapCollection(collection, media));
  } catch (e) {
    logger.debug('Something went wrong retrieving collection', {
      label: 'API',
      errorMessage: e.message,
      collectionId: req.params.id,
    });
    return next({
      status: 500,
      message: 'Unable to retrieve collection.',
    });
  }
});

export default collectionRoutes;
