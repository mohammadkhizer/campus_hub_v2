/**
 * Read-only script to list existing public Cloudinary assets under campus_hub_uploads/.
 * Does NOT modify or delete any files.
 *
 * Usage:
 *   npx tsx src/scripts/list-public-uploads.ts
 */

import 'dotenv/config';
import { v2 as cloudinary } from 'cloudinary';

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME || process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

async function main() {
  const res = await cloudinary.api.resources({
    type: 'upload',
    prefix: 'campus_hub_uploads',
    max_results: 100,
  });

  if (!res.resources || res.resources.length === 0) {
    console.log('No public resources found under campus_hub_uploads/.');
    return;
  }

  console.table(
    res.resources.map((r: any) => ({
      public_id: r.public_id,
      resource_type: r.resource_type,
      format: r.format,
      bytes: r.bytes,
      created_at: r.created_at,
    }))
  );
}

main().catch((err) => {
  console.error('Failed to list Cloudinary resources:', err.message);
  process.exit(1);
});

