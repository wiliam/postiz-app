import {
  AuthTokenDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import dayjs from 'dayjs';
import {
  BadBody,
  SocialAbstract,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import axios from 'axios';
import FormDataNew from 'form-data';
import mime from 'mime-types';
import { Integration } from '@prisma/client';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import { AuthService } from '@gitroom/helpers/auth/auth.service';

export class VkProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 2; // VK has moderate API limits
  identifier = 'vk';
  name = 'VK';
  isBetweenSteps = false;
  scopes = [] as string[];

  editor = 'normal' as const;
  maxLength() {
    return 2048;
  }

  async customFields() {
    return [
      {
        key: 'token',
        label: 'Community access token',
        validation: `/^.{20,}$/`,
        type: 'password' as const,
        hint: 'Community → Manage → API usage → Access tokens. Scopes: wall, photos, docs, stories',
      },
      {
        key: 'groupId',
        label: 'Community ID (digits only)',
        validation: `/^\\d+$/`,
        type: 'text' as const,
      },
    ];
  }

  async generateAuthUrl() {
    const state = makeId(6);
    return {
      url: '',
      codeVerifier: makeId(10),
      state,
    };
  }

  async refreshToken(refresh: string): Promise<AuthTokenDetails> {
    return {
      id: '',
      name: '',
      accessToken: '',
      refreshToken: '',
      expiresIn: 0,
      picture: '',
      username: '',
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }): Promise<AuthTokenDetails | string> {
    const { token, groupId } = JSON.parse(
      Buffer.from(params.code, 'base64').toString()
    );

    const { response } = await (
      await this.fetch(
        `https://api.vk.com/method/groups.getById?group_id=${groupId}&access_token=${token}&v=5.251`
      )
    ).json();

    const group = response?.groups?.[0] ?? response?.[0];

    if (!group?.id) {
      return 'Invalid community token or community ID';
    }

    return {
      id: `vk-group-${group.id}`,
      name: group.name,
      accessToken: token,
      refreshToken: '',
      expiresIn: dayjs().add(100, 'years').unix() - dayjs().unix(),
      picture: group.photo_200 || '',
      username: group.screen_name || String(group.id),
    };
  }

  private assertNoVkError(response: any, context: string): void {
    if (response?.error) {
      throw new BadBody(
        this.identifier,
        JSON.stringify(response),
        {} as BodyInit,
        `VK ${context}: ${response.error.error_code} ${response.error.error_msg}`
      );
    }
  }

  private getVkCreds(integration: Integration): {
    token: string;
    groupId: string;
  } {
    const { token, groupId } = JSON.parse(
      AuthService.fixedDecryption(integration.customInstanceDetails!)
    );
    return { token, groupId };
  }

  private async uploadMedia(
    groupId: string,
    accessToken: string,
    post: PostDetails
  ): Promise<{ id: string; type: string; ownerId: string }[]> {
    return await Promise.all(
      (post?.media || []).map(async (media) => {
        const all = await (
          await this.fetch(
            hasExtension(media.path, 'mp4')
              ? `https://api.vk.com/method/video.save?group_id=${groupId}&access_token=${accessToken}&v=5.251`
              : `https://api.vk.com/method/photos.getWallUploadServer?group_id=${groupId}&access_token=${accessToken}&v=5.251`
          )
        ).json();

        this.assertNoVkError(
          all,
          hasExtension(media.path, 'mp4') ? 'video.save' : 'photos.getWallUploadServer'
        );

        const { data } = await axios.get(media.path!, {
          responseType: 'stream',
        });

        const slash = media.path.split('/').at(-1);

        const formData = new FormDataNew();
        formData.append('photo', data, {
          filename: slash,
          contentType: mime.lookup(slash!) || '',
        });
        const value = (
          await axios.post(all.response.upload_url, formData, {
            headers: {
              ...formData.getHeaders(),
            },
          })
        ).data;

        if (hasExtension(media.path, 'mp4')) {
          return {
            id: all.response.video_id,
            ownerId: String(all.response.owner_id),
            type: 'video',
          };
        }

        const formSend = new FormData();
        formSend.append('photo', value.photo);
        formSend.append('server', value.server);
        formSend.append('hash', value.hash);
        formSend.append('group_id', groupId);

        const savedPhotoResponse = await (
          await this.fetch(
            `https://api.vk.com/method/photos.saveWallPhoto?access_token=${accessToken}&v=5.251`,
            {
              method: 'POST',
              body: formSend,
            }
          )
        ).json();

        this.assertNoVkError(savedPhotoResponse, 'photos.saveWallPhoto');

        const [savedPhoto] = savedPhotoResponse.response;

        return {
          id: savedPhoto.id,
          ownerId: String(savedPhoto.owner_id),
          type: 'photo',
        };
      })
    );
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const { groupId } = this.getVkCreds(integration);

    const [firstPost] = postDetails;

    // Upload media for the first post
    const mediaList = await this.uploadMedia(groupId, accessToken, firstPost);

    const body = new FormData();
    body.append('message', firstPost.message);
    body.append('owner_id', `-${groupId}`);
    body.append('from_group', '1');

    if (mediaList.length) {
      body.append(
        'attachments',
        mediaList.map((p) => `${p.type}${p.ownerId}_${p.id}`).join(',')
      );
    }

    const postResponse = await (
      await this.fetch(
        `https://api.vk.com/method/wall.post?v=5.251&access_token=${accessToken}`,
        {
          method: 'POST',
          body,
        }
      )
    ).json();

    this.assertNoVkError(postResponse, 'wall.post');

    const { response } = postResponse;

    return [
      {
        id: firstPost.id,
        postId: String(response?.post_id),
        releaseURL: `https://vk.com/wall-${groupId}_${response?.post_id}`,
        status: 'completed',
      },
    ];
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const { groupId } = this.getVkCreds(integration);

    const [commentPost] = postDetails;

    // Upload media for the comment
    const mediaList = await this.uploadMedia(
      groupId,
      accessToken,
      commentPost
    );

    const body = new FormData();
    body.append('message', commentPost.message);
    body.append('post_id', postId);
    body.append('owner_id', `-${groupId}`);
    body.append('from_group', '1');

    if (mediaList.length) {
      body.append(
        'attachments',
        mediaList.map((p) => `${p.type}${p.ownerId}_${p.id}`).join(',')
      );
    }

    const commentResponse = await (
      await this.fetch(
        `https://api.vk.com/method/wall.createComment?v=5.251&access_token=${accessToken}`,
        {
          method: 'POST',
          body,
        }
      )
    ).json();

    this.assertNoVkError(commentResponse, 'wall.createComment');

    const { response } = commentResponse;

    return [
      {
        id: commentPost.id,
        postId: String(response?.comment_id),
        releaseURL: `https://vk.com/wall-${groupId}_${postId}`,
        status: 'completed',
      },
    ];
  }
}
