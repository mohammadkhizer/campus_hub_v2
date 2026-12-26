import { v2 as cloudinary } from 'cloudinary';

function ensureCloudinaryConfigured() {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME || process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
  });
}

/**
 * Re-signs a stored Cloudinary private download URL so links continue working
 * after the initial 15-minute expiry window. Non-private URLs are returned as-is.
 */
export function resignPrivateCloudinaryUrl(url?: string | null): string {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    if (
      parsed.hostname === 'api.cloudinary.com' &&
      parsed.pathname.includes('/download')
    ) {
      const publicId = parsed.searchParams.get('public_id');
      if (!publicId) return url;
      const format = parsed.searchParams.get('format') || '';
      const pathParts = parsed.pathname.split('/');
      const downloadIdx = pathParts.indexOf('download');
      const resourceType =
        parsed.searchParams.get('resource_type') ||
        (downloadIdx > 0 ? pathParts[downloadIdx - 1] : 'raw') ||
        'raw';

      ensureCloudinaryConfigured();
      const expiresAt = Math.floor(Date.now() / 1000) + 15 * 60;
      return cloudinary.utils.private_download_url(publicId, format, {
        resource_type: resourceType,
        type: 'private',
        expires_at: expiresAt,
      });
    }
    return url;
  } catch {
    return url;
  }
}

