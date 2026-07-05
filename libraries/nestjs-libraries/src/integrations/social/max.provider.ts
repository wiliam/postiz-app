import dayjs from 'dayjs';
import {
  BadBody,
  SocialAbstract,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import {
  AuthTokenDetails,
  GenerateAuthUrlResponse,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { Integration } from '@prisma/client';
import { AuthService } from '@gitroom/helpers/auth/auth.service';

const MAX_API = 'https://platform-api2.max.ru';
// Added to support local storage posting (mirrors telegram.provider.ts)
const frontendURL = process.env.FRONTEND_URL || 'http://localhost:5000';

export class MaxProvider extends SocialAbstract implements SocialProvider {
  identifier = 'max';
  name = 'MAX';
  isBetweenSteps = false;
  scopes: string[] = [];
  editor = 'normal' as const;

  maxLength() {
    return 4000;
  }

  async customFields() {
    return [
      {
        key: 'botToken',
        label: 'Bot token',
        validation: `/^.{10,}$/`,
        type: 'password' as const,
        hint: 'Create a bot on dev.max.ru and add it as admin to your channel',
      },
      {
        key: 'chatLink',
        label: 'Channel link or username',
        validation: `/^.{2,}$/`,
        type: 'text' as const,
      },
    ];
  }

  async generateAuthUrl(): Promise<GenerateAuthUrlResponse> {
    return { url: '', codeVerifier: makeId(10), state: makeId(6) };
  }

  async refreshToken(refreshToken: string): Promise<AuthTokenDetails> {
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

  private assertNoMaxError(response: any, context: string): void {
    if (response?.error || response?.code) {
      throw new BadBody(
        this.identifier,
        JSON.stringify(response),
        {} as BodyInit,
        `MAX ${context}: ${response.code || response.error} ${
          response.message || ''
        }`
      );
    }
  }

  async authenticate(params: {
    code: string;
    codeVerifier?: string;
    refresh?: string;
  }): Promise<AuthTokenDetails | string> {
    const { botToken, chatLink } = JSON.parse(
      Buffer.from(params.code, 'base64').toString()
    );

    const link = chatLink.replace(/^@/, '').replace(/^https?:\/\/max\.ru\//, '');

    const chat = await (
      await this.fetch(`${MAX_API}/chats/${encodeURIComponent(link)}`, {
        headers: { Authorization: botToken },
      })
    ).json();

    this.assertNoMaxError(chat, 'chats.get');

    if (!chat?.chat_id) {
      return 'Channel not found or the bot is not a member';
    }

    return {
      id: `max-${chat.chat_id}`,
      name: chat.title || link,
      accessToken: String(chat.chat_id),
      refreshToken: '',
      expiresIn: dayjs().add(100, 'years').unix() - dayjs().unix(),
      picture: chat.icon?.url || '',
      username: link,
    };
  }

  private creds(integration: Integration): {
    botToken: string;
    chatLink: string;
  } {
    return JSON.parse(
      AuthService.fixedDecryption(integration.customInstanceDetails!)
    );
  }

  private async uploadAttachment(
    botToken: string,
    media: { type: string; path: string }
  ) {
    const type = media.type === 'video' ? 'video' : 'image';

    // media.path may be a relative local storage path; rewrite it to an
    // absolute URL the same way telegram.provider.ts does.
    const mediaUrl =
      media.path?.indexOf('http') === -1
        ? `${frontendURL}/${media.path.replace(/^\//, '')}`
        : media.path;

    const upload = await (
      await this.fetch(`${MAX_API}/uploads?type=${type}`, {
        method: 'POST',
        headers: { Authorization: botToken },
      })
    ).json();

    this.assertNoMaxError(upload, 'uploads.request');

    if (!upload?.url) {
      throw new BadBody(
        this.identifier,
        JSON.stringify(upload),
        {} as BodyInit,
        'MAX uploads.request: missing upload url'
      );
    }

    const file = await fetch(mediaUrl);
    const form = new FormData();
    form.append('data', await file.blob(), 'media');

    const uploaded = await (
      await fetch(upload.url, { method: 'POST', body: form })
    ).json();

    this.assertNoMaxError(uploaded, 'uploads.send');

    // Images may alternatively be attached via payload:{url}; keep the
    // token-based shape as the default, falling back to whichever field the
    // upload server actually returned.
    const payload =
      uploaded.photos ??
      (uploaded.token || upload.token
        ? { token: uploaded.token ?? upload.token }
        : { url: uploaded.url });

    return { type, payload };
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const { botToken, chatLink } = this.creds(integration);
    const [firstPost] = postDetails;

    const attachments = [];
    for (const media of firstPost.media || []) {
      attachments.push(await this.uploadAttachment(botToken, media));
    }

    const body = await (
      await this.fetch(`${MAX_API}/messages?chat_id=${accessToken}`, {
        method: 'POST',
        headers: {
          Authorization: botToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text: firstPost.message,
          ...(attachments.length ? { attachments } : {}),
        }),
      })
    ).json();

    this.assertNoMaxError(body, 'messages.send');

    const messageId = body?.message?.body?.mid || '';

    return [
      {
        id: firstPost.id,
        postId: String(messageId),
        releaseURL: `https://max.ru/${chatLink.replace(/^@/, '')}`,
        status: 'completed',
      },
    ];
  }
}
