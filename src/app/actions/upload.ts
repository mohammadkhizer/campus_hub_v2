'use server';

import { v2 as cloudinary } from 'cloudinary';
import { getSessionAction } from '@/app/actions/auth';
import { logger } from '@/lib/logger';
import { createAction, ActionResponse } from '@/lib/action-factory';
import { USER_ROLES } from '@/lib/constants';
import { z } from 'zod';

const MAX_UPLOAD_BYTES = 4 * 1024 * 1024; // 4 MB (fits within Vercel 4.5 MB Serverless body limit)

const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);

const PRIVATE_PURPOSES = new Set(['resume', 'complaint_evidence']);

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME || process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

function verifyMagicBytes(buffer: Buffer, mimeType: string): boolean {
  if (buffer.length < 4) return false;

  switch (mimeType) {
    case 'application/pdf':
      return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
    case 'image/png':
      return (
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47
      );
    case 'image/jpeg':
      return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    case 'image/gif': {
      const hdr = buffer.subarray(0, 6).toString('ascii');
      return hdr === 'GIF87a' || hdr === 'GIF89a';
    }
    case 'image/webp':
      return (
        buffer.length >= 12 &&
        buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buffer.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
      return (
        buffer[0] === 0x50 &&
        buffer[1] === 0x4b &&
        buffer[2] === 0x03 &&
        buffer[3] === 0x04
      );
    case 'application/msword':
      return (
        buffer[0] === 0xd0 &&
        buffer[1] === 0xcf &&
        buffer[2] === 0x11 &&
        buffer[3] === 0xe0
      );
    default:
      return false;
  }
}

export async function uploadFileToCloudinary(formData: FormData) {
  try {
    const session = await getSessionAction();
    if (!session) {
      return { success: false, error: 'Unauthorized. Please log in.', code: 'UNAUTHORIZED' };
    }

    const file = formData.get('file') as File;
    const purpose = ((formData.get('purpose') as string) || 'general').trim();

    if (!file) {
      return { success: false, error: 'No file provided', code: 'VALIDATION_ERROR' };
    }

    if (file.size <= 0 || file.size > MAX_UPLOAD_BYTES) {
      return {
        success: false,
        error: 'File size must be between 1 byte and 4 MB.',
        code: 'VALIDATION_ERROR',
      };
    }

    const mimeType = file.type || '';
    if (!ALLOWED_MIME_TYPES.has(mimeType)) {
      return {
        success: false,
        error: `Unsupported file type: ${mimeType || 'unknown'}`,
        code: 'VALIDATION_ERROR',
      };
    }

    const bytes = await file.arrayBuffer();
    const buffer = Buffer.from(bytes);

    if (!verifyMagicBytes(buffer, mimeType)) {
      logger.security('File upload rejected: magic bytes mismatch', {
        userId: session.id,
        declaredMime: mimeType,
      });
      return {
        success: false,
        error: 'File content does not match its declared MIME type.',
        code: 'VALIDATION_ERROR',
      };
    }

    const isPrivate = PRIVATE_PURPOSES.has(purpose);
    const folder = isPrivate ? `campus_hub_private/${purpose}` : 'campus_hub_uploads';
    const base64Data = buffer.toString('base64');
    const fileUri = `data:${mimeType};base64,${base64Data}`;

    const result = await cloudinary.uploader.upload(fileUri, {
      resource_type: 'auto',
      folder,
      ...(isPrivate ? { type: 'private' as const } : {}),
    });

    let accessUrl = result.secure_url;
    if (isPrivate) {
      const expiresAt = Math.floor(Date.now() / 1000) + 15 * 60; // 15 min signed URL
      accessUrl = cloudinary.utils.private_download_url(
        result.public_id,
        result.format || '',
        {
          resource_type: result.resource_type || 'raw',
          type: 'private',
          expires_at: expiresAt,
        }
      );
    }

    logger.info('File uploaded to Cloudinary', {
      userId: session.id,
      publicId: result.public_id,
      isPrivate,
      purpose,
    });

    return {
      success: true,
      url: accessUrl,
      publicId: result.public_id,
      resourceType: result.resource_type,
      format: result.format,
      isPrivate,
    };
  } catch (error: any) {
    logger.error('Cloudinary upload error', { error: error.message });
    return { success: false, error: error.message || 'File upload failed', code: 'INTERNAL_ERROR' };
  }
}

export async function getSignedAssetUrlAction(input: {
  publicId: string;
  format?: string;
  resourceType?: string;
}): Promise<ActionResponse<{ url: string }>> {
  return createAction(
    {
      name: 'getSignedAssetUrlAction',
      allowedRoles: [
        USER_ROLES.STUDENT,
        USER_ROLES.TEACHER,
        USER_ROLES.ADMINISTRATOR,
        USER_ROLES.SUPERADMIN,
      ],
      inputSchema: z.object({
        publicId: z.string().min(1),
        format: z.string().optional(),
        resourceType: z.string().optional(),
      }),
      handler: async (validated) => {
        const expiresAt = Math.floor(Date.now() / 1000) + 15 * 60;
        const url = cloudinary.utils.private_download_url(
          validated.publicId,
          validated.format || '',
          {
            resource_type: validated.resourceType || 'raw',
            type: 'private',
            expires_at: expiresAt,
          }
        );
        return { url };
      },
    },
    input
  );
}
