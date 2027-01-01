import RadarrAPI from '@server/api/servarr/radarr';
import SonarrAPI from '@server/api/servarr/sonarr';
import {
  MediaRequestStatus,
  MediaStatus,
  MediaType,
} from '@server/constants/media';
import { getRepository } from '@server/datasource';
import Media from '@server/entity/Media';
import {
  BlocklistedMediaError,
  DuplicateMediaRequestError,
  MediaRequest,
  NoSeasonsAvailableError,
  QuotaRestrictedError,
  RequestPermissionError,
} from '@server/entity/MediaRequest';
import SeasonRequest from '@server/entity/SeasonRequest';
import { User } from '@server/entity/User';
import type {
  MediaRequestBody,
  RequestResultsResponse,
} from '@server/interfaces/api/requestInterfaces';
import {
  changeEpisodeRemovals,
  episodeRemovals,
  requestLibrary,
  seasonsAskedAgain,
} from '@server/lib/episodeRemovals'; // Levac fork
import {
  FanoutError,
  applyDestination,
  canManageFanout,
  destinationFor,
  fanoutOwners,
  fanoutStatus,
  noteFanoutHelp,
  parseMediaId,
  parseMediaType,
  requestFanoutHelp,
  resolveOwner,
} from '@server/lib/fanout';
import {
  forgetJoined,
  markJoined,
  takenSeasons,
} from '@server/lib/joinedRequest'; // Levac fork
import { libraryAccess, requestOwnerPatterns } from '@server/lib/libraryAccess';
import { skipsSearch } from '@server/lib/noSearch'; // Levac fork
import {
  keepOwnDestination,
  keepStoredDestination,
} from '@server/lib/ownDestination'; // Levac fork
import { Permission } from '@server/lib/permissions';
import { PipelineError } from '@server/lib/pipelineClient'; // Levac fork
import { handOverRequest } from '@server/lib/pipelineControl'; // Levac fork
import { stuckRequestIds } from '@server/lib/pipelineStatus'; // Levac fork
import { getSettings } from '@server/lib/settings';
import { maySeeTitle, toggleLibrary } from '@server/lib/titleLibraries'; // Levac fork
import logger from '@server/logger';
import { isAuthenticated } from '@server/middleware/auth';
import { MediaRequestSubscriber } from '@server/subscriber/MediaRequestSubscriber'; // Levac fork
import requestLock, {
  mediaKey,
  mediaLock,
  requestKey,
  userKey,
} from '@server/utils/requestLock';
import { Router } from 'express';
import { omit } from 'lodash';
import { Brackets } from 'typeorm';

const requestRoutes = Router();

/**
 * Levac fork: a new request as its maker may see it. Upstream answers with the
 * title and everybody's requests for it, their users' permissions included.
 */
function asAnswer(request: MediaRequest, user: User) {
  return {
    ...request,
    media: omit(request.media.filter(user), ['requests', 'watchlists']),
    requestedBy:
      request.requestedBy?.id === user.id
        ? request.requestedBy
        : request.requestedBy?.filter(),
    modifiedBy: request.modifiedBy?.filter(),
  };
}

const fanoutFailure = (
  error: unknown,
  next: (error: { status: number; message: string }) => void
) => {
  const known = error instanceof FanoutError || error instanceof PipelineError;
  if (!known)
    logger.error('Fan-out request failed', {
      label: 'Fan-out',
      errorMessage: (error as Error)?.message ?? String(error),
    });
  const failure = known
    ? error
    : new FanoutError(500, 'Unable to process fan-out request.');
  next({ status: failure.status, message: failure.message });
};

requestRoutes.get('/destination', async (req, res, next) => {
  try {
    if (!canManageFanout(req.user))
      throw new FanoutError(
        403,
        'You do not have permission to select another request destination.'
      );
    const destination = await destinationFor(
      Number(req.query.userId),
      parseMediaType(req.query.mediaType),
      String(req.query.is4k) === 'true'
    );
    if (!destination)
      throw new FanoutError(
        404,
        'No destination mapping exists for that user and media type.'
      );
    return res.json(destination);
  } catch (error) {
    fanoutFailure(error, next);
  }
});

requestRoutes.get('/fanout/owners', async (req, res, next) => {
  try {
    const type = req.query.mediaType
      ? parseMediaType(req.query.mediaType)
      : undefined;
    return res.json({
      owners: await fanoutOwners(
        req.user,
        type,
        parseMediaId(req.query.tmdbId),
        parseMediaId(req.query.tvdbId)
      ),
    });
  } catch (error) {
    fanoutFailure(error, next);
  }
});

requestRoutes.get('/fanout/status', async (req, res, next) => {
  try {
    return res.json(
      await fanoutStatus(
        req.user,
        req.query.owner as string | undefined,
        parseMediaType(req.query.mediaType),
        parseMediaId(req.query.tmdbId),
        parseMediaId(req.query.tvdbId)
      )
    );
  } catch (error) {
    fanoutFailure(error, next);
  }
});

requestRoutes.post('/fanout', async (req, res, next) => {
  try {
    const type = parseMediaType(req.body.mediaType);
    const tmdbId = parseMediaId(req.body.tmdbId);
    const tvdbId = parseMediaId(req.body.tvdbId);
    await resolveOwner(req.user, req.body.owner);
    if (
      req.body.desiredState !== 'absent' &&
      (tmdbId || tvdbId) &&
      !(await maySeeTitle(req.user, type, tmdbId, tvdbId))
    )
      throw new FanoutError(403, "It isn't in a library you can see.");
    return res.json(
      await toggleLibrary(
        req.user as User,
        req.body.owner,
        type,
        tmdbId,
        tvdbId,
        req.body.desiredState
      )
    );
  } catch (error) {
    fanoutFailure(error, next);
  }
});

// Single episodes of a show, for the Media Pipeline (server/lib/episodeRemovals.ts).
requestRoutes.get('/fanout/episodes', async (req, res, next) => {
  try {
    return res.json(
      await episodeRemovals(req.user, req.query.tmdbId, req.query.owner)
    );
  } catch (error) {
    fanoutFailure(error, next);
  }
});

requestRoutes.post('/fanout/episodes', async (req, res, next) => {
  try {
    return res.json(await changeEpisodeRemovals(req.user, req.body));
  } catch (error) {
    fanoutFailure(error, next);
  }
});

requestRoutes.post('/fanout/help', async (req, res, next) => {
  try {
    return res.json(
      await requestFanoutHelp(
        req.user,
        req.body.owner,
        parseMediaType(req.body.mediaType),
        parseMediaId(req.body.tmdbId),
        parseMediaId(req.body.tvdbId),
        req.body.clientError
      )
    );
  } catch (error) {
    fanoutFailure(error, next);
  }
});

requestRoutes.post('/fanout/help/:helpId/note', async (req, res, next) => {
  try {
    const helpId = parseMediaId(req.params.helpId);
    if (!helpId) throw new FanoutError(400, 'Invalid help ID.');
    return res.json(
      await noteFanoutHelp(req.user, helpId, req.body.status, req.body.note)
    );
  } catch (error) {
    fanoutFailure(error, next);
  }
});

requestRoutes.get<Record<string, unknown>, RequestResultsResponse>(
  '/',
  async (req, res, next) => {
    try {
      const pageSize = req.query.take ? Number(req.query.take) : 10;
      const skip = req.query.skip ? Number(req.query.skip) : 0;
      const requestedBy = req.query.requestedBy
        ? Number(req.query.requestedBy)
        : null;
      const mediaType = (req.query.mediaType as MediaType | 'all') || 'all';

      let statusFilter: MediaRequestStatus[];

      switch (req.query.filter) {
        case 'approved':
        case 'processing':
          statusFilter = [MediaRequestStatus.APPROVED];
          break;
        case 'pending':
          statusFilter = [MediaRequestStatus.PENDING];
          break;
        case 'unavailable':
          statusFilter = [
            MediaRequestStatus.PENDING,
            MediaRequestStatus.APPROVED,
          ];
          break;
        case 'failed':
          statusFilter = [MediaRequestStatus.FAILED];
          break;
        case 'completed':
        case 'available':
        case 'deleted':
          statusFilter = [MediaRequestStatus.COMPLETED];
          break;
        // Levac fork: open requests the Media Pipeline says have a problem.
        case 'stuck':
          statusFilter = [
            MediaRequestStatus.APPROVED,
            MediaRequestStatus.COMPLETED,
          ];
          break;
        default:
          statusFilter = [
            MediaRequestStatus.PENDING,
            MediaRequestStatus.APPROVED,
            MediaRequestStatus.DECLINED,
            MediaRequestStatus.FAILED,
            MediaRequestStatus.COMPLETED,
          ];
      }

      let mediaStatusFilter: MediaStatus[];

      switch (req.query.filter) {
        case 'available':
          mediaStatusFilter = [MediaStatus.AVAILABLE];
          break;
        case 'processing':
        case 'unavailable':
          mediaStatusFilter = [
            MediaStatus.UNKNOWN,
            MediaStatus.PENDING,
            MediaStatus.PROCESSING,
            MediaStatus.PARTIALLY_AVAILABLE,
          ];
          break;
        case 'deleted':
          mediaStatusFilter = [MediaStatus.DELETED];
          break;
        default:
          mediaStatusFilter = [
            MediaStatus.UNKNOWN,
            MediaStatus.PENDING,
            MediaStatus.PROCESSING,
            MediaStatus.PARTIALLY_AVAILABLE,
            MediaStatus.AVAILABLE,
            MediaStatus.DELETED,
          ];
      }

      let sortFilter: string;
      let sortDirection: 'ASC' | 'DESC';

      switch (req.query.sort) {
        case 'modified':
          sortFilter = 'request.updatedAt';
          break;
        case 'added':
          sortFilter = 'request.createdAt';
          break;
        default:
          sortFilter = 'request.id';
      }

      switch (req.query.sortDirection) {
        case 'asc':
          sortDirection = 'ASC';
          break;
        default:
          sortDirection = 'DESC';
      }

      let query = getRepository(MediaRequest)
        .createQueryBuilder('request')
        .leftJoinAndSelect('request.media', 'media')
        .leftJoinAndSelect('request.seasons', 'seasons')
        .leftJoinAndSelect('request.modifiedBy', 'modifiedBy')
        .leftJoinAndSelect('request.requestedBy', 'requestedBy')
        .where('request.status IN (:...requestStatus)', {
          requestStatus: statusFilter,
        })
        .andWhere(
          '((request.is4k = false AND media.status IN (:...mediaStatus)) OR (request.is4k = true AND media.status4k IN (:...mediaStatus)))',
          {
            mediaStatus: mediaStatusFilter,
          }
        );

      if (req.query.filter === 'stuck') {
        // 0 is nobody's request: an empty list is not valid SQL.
        query = query.andWhere('request.id IN (:...stuck)', {
          stuck: [0, ...(await stuckRequestIds())],
        });
      }

      if (
        !req.user?.hasPermission(
          [Permission.MANAGE_REQUESTS, Permission.REQUEST_VIEW],
          { type: 'or' }
        )
      ) {
        if (requestedBy && requestedBy !== req.user?.id) {
          return next({
            status: 403,
            message: "You do not have permission to view this user's requests.",
          });
        }

        query = query.andWhere('requestedBy.id = :id', {
          id: req.user?.id,
        });
      } else if (requestedBy) {
        query = query.andWhere('requestedBy.id = :id', {
          id: requestedBy,
        });
      }

      // Levac fork: their own requests and those for libraries they can see on
      // Plex, by the request's root folder (server/lib/libraryAccess.ts).
      const access = await libraryAccess(req.user);
      if (access) {
        const roots = requestOwnerPatterns(access.owners);
        query = query.andWhere(
          new Brackets((qb) => {
            qb.where('requestedBy.id = :libraryViewer', {
              libraryViewer: req.user?.id,
            });
            roots.forEach((root, i) =>
              qb.orWhere(`LOWER(request.rootFolder) LIKE :libraryRoot${i}`, {
                [`libraryRoot${i}`]: root,
              })
            );
          })
        );
      }

      switch (mediaType) {
        case 'all':
          break;
        case 'movie':
          query = query.andWhere('request.type = :type', {
            type: MediaType.MOVIE,
          });
          break;
        case 'tv':
          query = query.andWhere('request.type = :type', {
            type: MediaType.TV,
          });
          break;
      }

      const [requests, requestCount] = await query
        .orderBy(sortFilter, sortDirection)
        .addOrderBy('request.id', sortDirection)
        .take(pageSize)
        .skip(skip)
        .getManyAndCount();

      // Levac: whose download it is, for the Media Pipeline (and managers).
      if (req.user?.hasPermission(Permission.MANAGE_REQUESTS))
        await markJoined(requests);

      const settings = getSettings();

      // get all quality profiles for every configured sonarr server
      const sonarrServers = await Promise.all(
        settings.sonarr.map(async (sonarrSetting) => {
          const sonarr = new SonarrAPI({
            apiKey: sonarrSetting.apiKey,
            url: SonarrAPI.buildUrl(sonarrSetting, '/api/v3'),
          });

          return {
            id: sonarrSetting.id,
            profiles: await sonarr.getProfiles().catch(() => undefined),
          };
        })
      );

      // get all quality profiles for every configured radarr server
      const radarrServers = await Promise.all(
        settings.radarr.map(async (radarrSetting) => {
          const radarr = new RadarrAPI({
            apiKey: radarrSetting.apiKey,
            url: RadarrAPI.buildUrl(radarrSetting, '/api/v3'),
          });

          return {
            id: radarrSetting.id,
            profiles: await radarr.getProfiles().catch(() => undefined),
          };
        })
      );

      // add profile names to the media requests, with undefined if not found
      let mappedRequests = requests.map((r) => {
        switch (r.type) {
          case MediaType.MOVIE: {
            const profileName = radarrServers
              .find((serverr) => serverr.id === r.serverId)
              ?.profiles?.find((profile) => profile.id === r.profileId)?.name;

            return {
              ...r,
              profileName,
            };
          }
          case MediaType.TV: {
            return {
              ...r,
              profileName: sonarrServers
                .find((serverr) => serverr.id === r.serverId)
                ?.profiles?.find((profile) => profile.id === r.profileId)?.name,
            };
          }
        }
      });

      // add canRemove prop if user has permission
      if (req.user?.hasPermission(Permission.MANAGE_REQUESTS)) {
        mappedRequests = mappedRequests.map((r) => {
          switch (r.type) {
            case MediaType.MOVIE: {
              return {
                ...r,
                // check if the radarr server for this request is configured
                canRemove: radarrServers.some(
                  (server) =>
                    server.id ===
                    (r.is4k ? r.media.serviceId4k : r.media.serviceId)
                ),
              };
            }
            case MediaType.TV: {
              return {
                ...r,
                // check if the sonarr server for this request is configured
                canRemove: sonarrServers.some(
                  (server) =>
                    server.id ===
                    (r.is4k ? r.media.serviceId4k : r.media.serviceId)
                ),
              };
            }
          }
        });
      }

      return res.status(200).json({
        pageInfo: {
          pages: Math.ceil(requestCount / pageSize),
          pageSize,
          results: requestCount,
          page: Math.ceil(skip / pageSize) + 1,
        },
        results: mappedRequests,
        serviceErrors: {
          radarr: radarrServers
            .filter((s) => !s.profiles)
            .map((s) => ({
              id: s.id,
              name:
                settings.radarr.find((r) => r.id === s.id)?.name ||
                `Radarr ${s.id}`,
            })),
          sonarr: sonarrServers
            .filter((s) => !s.profiles)
            .map((s) => ({
              id: s.id,
              name:
                settings.sonarr.find((r) => r.id === s.id)?.name ||
                `Sonarr ${s.id}`,
            })),
        },
      });
    } catch (e) {
      next({ status: 500, message: e.message });
    }
  }
);

requestRoutes.post<never, MediaRequest, MediaRequestBody>(
  '/',
  async (req, res, next) => {
    try {
      if (!req.user) {
        return next({
          status: 401,
          message: 'You must be logged in to request media.',
        });
      }
      const request = await MediaRequest.request(
        // Levac fork: into their own library, whatever root folder was sent.
        await keepOwnDestination(
          await applyDestination(req.body),
          req.user,
          req.body.mediaType,
          !!req.body.is4k
        ),
        req.user
      );

      return res
        .status(201)
        .json(asAnswer(request, req.user) as unknown as MediaRequest);
    } catch (error) {
      if (!(error instanceof Error)) {
        return;
      }

      if (error instanceof FanoutError)
        return next({ status: error.status, message: error.message });
      switch (error.constructor) {
        case RequestPermissionError:
        case QuotaRestrictedError:
          return next({ status: 403, message: error.message });
        case DuplicateMediaRequestError:
          return next({ status: 409, message: error.message });
        case NoSeasonsAvailableError:
          return next({ status: 202, message: error.message });
        case BlocklistedMediaError:
          return next({ status: 403, message: error.message });
        default:
          return next({ status: 500, message: error.message });
      }
    }
  }
);

requestRoutes.get('/count', async (_req, res, next) => {
  const requestRepository = getRepository(MediaRequest);

  try {
    const query = requestRepository
      .createQueryBuilder('request')
      .innerJoinAndSelect('request.media', 'media');

    const totalCount = await query.getCount();

    const movieCount = await query
      .where('request.type = :requestType', {
        requestType: MediaType.MOVIE,
      })
      .getCount();

    const tvCount = await query
      .where('request.type = :requestType', {
        requestType: MediaType.TV,
      })
      .getCount();

    const pendingCount = await query
      .where('request.status = :requestStatus', {
        requestStatus: MediaRequestStatus.PENDING,
      })
      .getCount();

    const approvedCount = await query
      .where('request.status = :requestStatus', {
        requestStatus: MediaRequestStatus.APPROVED,
      })
      .getCount();

    const declinedCount = await query
      .where('request.status = :requestStatus', {
        requestStatus: MediaRequestStatus.DECLINED,
      })
      .getCount();

    const processingCount = await query
      .where('request.status = :requestStatus', {
        requestStatus: MediaRequestStatus.APPROVED,
      })
      .andWhere(
        '((request.is4k = false AND media.status != :availableStatus) OR (request.is4k = true AND media.status4k != :availableStatus))',
        {
          availableStatus: MediaStatus.AVAILABLE,
        }
      )
      .getCount();

    const availableCount = await query
      .where('request.status = :requestStatus', {
        requestStatus: MediaRequestStatus.APPROVED,
      })
      .andWhere(
        '((request.is4k = false AND media.status = :availableStatus) OR (request.is4k = true AND media.status4k = :availableStatus))',
        {
          availableStatus: MediaStatus.AVAILABLE,
        }
      )
      .getCount();

    const completedCount = await query
      .where('request.status = :requestStatus', {
        requestStatus: MediaRequestStatus.COMPLETED,
      })
      .getCount();

    return res.status(200).json({
      total: totalCount,
      movie: movieCount,
      tv: tvCount,
      pending: pendingCount,
      approved: approvedCount,
      declined: declinedCount,
      processing: processingCount,
      available: availableCount,
      completed: completedCount,
    });
  } catch (e) {
    logger.error('Something went wrong retrieving request counts', {
      label: 'API',
      errorMessage: e.message,
    });
    next({ status: 500, message: 'Unable to retrieve request counts.' });
  }
});

requestRoutes.get('/:requestId', async (req, res, next) => {
  const requestRepository = getRepository(MediaRequest);

  try {
    const request = await requestRepository.findOneOrFail({
      where: { id: Number(req.params.requestId) },
      relations: { requestedBy: true, modifiedBy: true },
    });

    if (
      request.requestedBy.id !== req.user?.id &&
      !req.user?.hasPermission(
        [Permission.MANAGE_REQUESTS, Permission.REQUEST_VIEW],
        { type: 'or' }
      )
    ) {
      return next({
        status: 403,
        message: 'You do not have permission to view this request.',
      });
    }
    if (req.user?.hasPermission(Permission.MANAGE_REQUESTS))
      await markJoined([request]); // Levac

    return res.status(200).json(request);
  } catch (e) {
    logger.debug('Failed to retrieve request.', {
      label: 'API',
      errorMessage: e.message,
    });
    next({ status: 404, message: 'Request not found.' });
  }
});

requestRoutes.put<{ requestId: string }>(
  '/:requestId',
  async (req, res, next) => {
    const requestRepository = getRepository(MediaRequest);
    const userRepository = getRepository(User);
    const requestId = Number(req.params.requestId);
    try {
      // Ordering is request then owner here, user then media on create, so no cycle
      return await requestLock.dispatch(requestKey(requestId), async () => {
        const request = await requestRepository.findOne({
          where: {
            id: requestId,
          },
        });

        if (!request) {
          return next({ status: 404, message: 'Request not found.' });
        }

        if (
          (request.requestedBy.id !== req.user?.id ||
            (request.type !== MediaType.TV &&
              !req.user?.hasPermission(Permission.REQUEST_ADVANCED))) &&
          !req.user?.hasPermission(Permission.MANAGE_REQUESTS)
        ) {
          return next({
            status: 403,
            message: 'You do not have permission to modify this request.',
          });
        }

        if (request.status !== MediaRequestStatus.PENDING) {
          return next({
            status: 409,
            message: 'Only pending requests can be modified.',
          });
        }

        // Levac fork: it stays where it was going, whatever folder was sent.
        if (req.user)
          req.body = await keepStoredDestination(req.body, req.user, request);

        const previousOwnerId = request.requestedBy.id;
        const previousFolder = request.rootFolder; // Levac fork
        const previousLibrary = requestLibrary(request); // Levac fork
        let requestUser = request.requestedBy;

        if (
          req.body.userId &&
          req.body.userId !== request.requestedBy.id &&
          !req.user?.hasPermission([
            Permission.MANAGE_USERS,
            Permission.MANAGE_REQUESTS,
          ])
        ) {
          return next({
            status: 403,
            message: 'You do not have permission to modify the request user.',
          });
        } else if (req.body.userId) {
          requestUser = await userRepository.findOneOrFail({
            where: { id: req.body.userId },
          });
        }

        // Reassignment moves every season on the request onto the new owner's
        // quota, so it is charged in full rather than as a delta
        const ownerChanging = requestUser.id !== previousOwnerId;

        return requestLock.dispatch(userKey(requestUser.id), async () => {
          if (request.type === MediaType.MOVIE) {
            if (ownerChanging && !request.ignoreQuota) {
              const quotas = await requestUser.getQuota();

              if (quotas.movie.restricted) {
                return next({
                  status: 403,
                  message: 'Movie Quota exceeded.',
                });
              }
            }

            request.serverId = req.body.serverId;
            request.profileId = req.body.profileId;
            request.rootFolder = req.body.rootFolder;
            request.tags = req.body.tags;
            request.requestedBy = requestUser as User;

            await requestRepository.save(request);
          } else if (request.type === MediaType.TV) {
            const mediaRepository = getRepository(Media);
            if (
              req.user?.hasPermission(
                [Permission.MANAGE_REQUESTS, Permission.REQUEST_ADVANCED],
                { type: 'or' }
              )
            ) {
              request.serverId = req.body.serverId;
              request.profileId = req.body.profileId;
              request.rootFolder = req.body.rootFolder;
              request.languageProfileId = req.body.languageProfileId;
              request.tags = req.body.tags;
            }
            request.requestedBy = requestUser as User;

            const requestedSeasons = req.body.seasons as number[] | undefined;

            if (!requestedSeasons || requestedSeasons.length === 0) {
              return next({
                status: 400,
                message:
                  'Missing seasons. If you want to cancel a series request, use the DELETE method.',
              });
            }

            // Same key as create, so an edit cannot claim a season that a new
            // request is taking at the same moment
            return mediaLock.dispatch(
              mediaKey(MediaType.TV, request.media.tmdbId),
              async () => {
                // Get existing media so we can work with all the requests
                const media = await mediaRepository.findOneOrFail({
                  where: {
                    tmdbId: request.media.tmdbId,
                    mediaType: MediaType.TV,
                  },
                  relations: { requests: true },
                });

                const currentSeasons = request.seasons.map(
                  (s) => s.seasonNumber
                );

                // Seasons other requests hold, and seasons the media already covers,
                // cannot be requested again, while the ones this request holds stay on it
                const taken = await takenSeasons(
                  media,
                  media.requests.filter((r) => r.id !== request.id),
                  requestUser,
                  request
                );
                const existingSeasons = taken.held;
                const coveredSeasons = taken.known.filter(
                  (sn) => !currentSeasons.includes(sn)
                );

                const filteredSeasons = requestedSeasons.filter(
                  (rs) => !existingSeasons.includes(rs)
                );

                const keptSeasons = filteredSeasons.filter((sn) =>
                  currentSeasons.includes(sn)
                );

                const newSeasons = filteredSeasons.filter(
                  (sn) =>
                    !currentSeasons.includes(sn) && !coveredSeasons.includes(sn)
                );

                const resultingSeasonCount =
                  keptSeasons.length + newSeasons.length;

                if (resultingSeasonCount === 0) {
                  return next({
                    status: 202,
                    message: 'No seasons available to request',
                  });
                }

                if (!request.ignoreQuota) {
                  const quotas = await requestUser.getQuota();

                  // Only the seasons getQuota already counted for this owner are
                  // paid for, so the edit is charged for everything it left out
                  const quotaWindowStart = new Date();
                  if (quotas.tv.days) {
                    quotaWindowStart.setDate(
                      quotaWindowStart.getDate() - quotas.tv.days
                    );
                  }

                  const countedAlready =
                    !ownerChanging &&
                    (!quotas.tv.days || request.createdAt > quotaWindowStart);

                  const priorSeasonCount = countedAlready
                    ? request.seasons.length
                    : 0;
                  const requiredSeasons =
                    resultingSeasonCount - priorSeasonCount;

                  if (
                    quotas.tv.limit &&
                    requiredSeasons > (quotas.tv.remaining ?? 0)
                  ) {
                    return next({
                      status: 403,
                      message: 'Series Quota exceeded.',
                    });
                  }
                }

                request.seasons = request.seasons.filter((rs) =>
                  keptSeasons.includes(rs.seasonNumber)
                );

                if (newSeasons.length > 0) {
                  logger.debug('Adding new seasons to request', {
                    label: 'Media Request',
                    newSeasons,
                  });
                  request.seasons.push(
                    ...newSeasons.map(
                      (ns) =>
                        new SeasonRequest({
                          seasonNumber: ns,
                          status: MediaRequestStatus.PENDING,
                        })
                    )
                  );
                }

                await requestRepository.save(request);

                // Levac fork: seasons added here are asked for like those of a
                // new request, and all of them in a library it now goes to. Of a
                // watchlist's own request, only those added: nobody asked for
                // the others.
                if (!(await skipsSearch(request))) {
                  const library = requestLibrary({
                    requestedBy: request.requestedBy,
                    // One that wasn't sent is left as it was.
                    rootFolder: request.rootFolder ?? previousFolder,
                  });
                  await seasonsAskedAgain(
                    library,
                    request,
                    request.isAutoRequest || library === previousLibrary
                      ? newSeasons
                      : request.seasons.map((s) => s.seasonNumber)
                  );
                }

                return res.status(200).json(request);
              }
            );
          }

          return res.status(200).json(request);
        });
      });
    } catch (e) {
      next({ status: 500, message: e.message });
    }
  }
);

requestRoutes.delete('/:requestId', async (req, res, next) => {
  const requestRepository = getRepository(MediaRequest);
  const requestId = Number(req.params.requestId);

  try {
    // Levac fork: a download somebody else waits for becomes theirs. Before any
    // lock, since the pipeline ends by deleting the request here. It does that
    // with the API key, and what comes with that key is always a plain delete.
    if (
      req.user?.hasPermission(Permission.MANAGE_REQUESTS) &&
      req.header('X-API-Key') !== getSettings().main.apiKey
    ) {
      const request = await requestRepository.findOne({
        where: { id: requestId },
      });
      if (request && (await handOverRequest(req.user, request)))
        return res.status(204).send();
    }

    return await requestLock.dispatch(requestKey(requestId), async () => {
      const request = await requestRepository.findOneOrFail({
        where: { id: requestId },
        relations: { requestedBy: true, modifiedBy: true },
      });

      if (
        !req.user?.hasPermission(Permission.MANAGE_REQUESTS) &&
        (request.requestedBy.id !== req.user?.id ||
          request.status !== MediaRequestStatus.PENDING)
      ) {
        return next({
          status: 401,
          message: 'You do not have permission to delete this request.',
        });
      }

      const { media, is4k } = request;
      // Nobody joins it any more once it is gone; whoever had takes over.
      await mediaLock.dispatch(
        mediaKey(media.mediaType, media.tmdbId),
        async () => {
          await requestRepository.remove(request);
          await forgetJoined(requestId);
        }
      );
      await new MediaRequestSubscriber().handOver(media, is4k);

      return res.status(204).send();
    });
  } catch (e) {
    if (e instanceof PipelineError)
      return next({ status: e.status, message: e.message });
    logger.error('Something went wrong deleting a request.', {
      label: 'API',
      errorMessage: e.message,
    });
    next({ status: 404, message: 'Request not found.' });
  }
});

requestRoutes.post<{
  requestId: string;
}>(
  '/:requestId/retry',
  isAuthenticated(Permission.MANAGE_REQUESTS),
  async (req, res, next) => {
    const requestRepository = getRepository(MediaRequest);
    const requestId = Number(req.params.requestId);

    try {
      return await requestLock.dispatch(requestKey(requestId), async () => {
        const request = await requestRepository.findOneOrFail({
          where: { id: requestId },
          relations: { requestedBy: true, modifiedBy: true },
        });

        if (request.status !== MediaRequestStatus.FAILED) {
          return next({
            status: 409,
            message: 'Only failed requests can be retried.',
          });
        }

        // this also triggers updating the parent media's status & sending to *arr
        request.status = MediaRequestStatus.APPROVED;
        request.modifiedBy = req.user;
        await mediaLock.dispatch(
          mediaKey(request.type, request.media.tmdbId),
          () => requestRepository.save(request)
        );

        return res.status(200).json(request);
      });
    } catch (e) {
      logger.error('Error processing request retry', {
        label: 'Media Request',
        message: e.message,
      });
      next({ status: 404, message: 'Request not found.' });
    }
  }
);

requestRoutes.post<{
  requestId: string;
  status: 'approve' | 'decline';
}>(
  '/:requestId/:status',
  isAuthenticated(Permission.MANAGE_REQUESTS),
  async (req, res, next) => {
    const requestRepository = getRepository(MediaRequest);
    const requestId = Number(req.params.requestId);

    try {
      return await requestLock.dispatch(requestKey(requestId), async () => {
        const request = await requestRepository.findOneOrFail({
          where: { id: requestId },
          relations: { requestedBy: true, modifiedBy: true },
        });

        let newStatus: MediaRequestStatus;

        switch (req.params.status) {
          case 'approve':
            newStatus = MediaRequestStatus.APPROVED;
            break;
          case 'decline':
            newStatus = MediaRequestStatus.DECLINED;
            break;
          default:
            return next({
              status: 400,
              message: 'Status must be approve or decline.',
            });
        }

        if (request.status !== MediaRequestStatus.PENDING) {
          return next({
            status: 409,
            message: 'Only pending requests can be approved or declined.',
          });
        }

        request.status = newStatus;
        request.modifiedBy = req.user;
        // Two people's requests for one title approved at once are one download
        await mediaLock.dispatch(
          mediaKey(request.type, request.media.tmdbId),
          () => requestRepository.save(request)
        );

        return res.status(200).json(request);
      });
    } catch (e) {
      logger.error('Error processing request update', {
        label: 'Media Request',
        message: e.message,
      });
      next({ status: 404, message: 'Request not found.' });
    }
  }
);

export default requestRoutes;
