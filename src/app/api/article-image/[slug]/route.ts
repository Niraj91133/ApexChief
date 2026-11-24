import { NextResponse } from 'next/server';
import { getArticleRawImageFromDB } from '@/lib/supabaseService';

export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ slug: string }> }
) {
  const { slug } = await params;
  const { searchParams } = new URL(request.url);
  const hasVersion = Boolean(searchParams.get('v'));
  const raw = await getArticleRawImageFromDB(slug);

  if (!raw) {
    return NextResponse.redirect(
      'https://images.unsplash.com/photo-1486406146926-c627a92ad1ab?w=1200'
    );
  }

  if (raw.startsWith('data:image/')) {
    const match = raw.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
    if (match) {
      const contentType = match[1];
      const buffer = Buffer.from(match[2], 'base64');
      return new NextResponse(buffer, {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Cache-Control': hasVersion
            ? 'public, max-age=300, must-revalidate'
            : 'no-store, no-cache, must-revalidate',
        },
      });
    }
  }

  if (raw.startsWith('http://') || raw.startsWith('https://') || raw.startsWith('/')) {
    return NextResponse.redirect(raw, {
      headers: {
        'Cache-Control': 'no-store, must-revalidate',
      },
    });
  }

  return NextResponse.redirect(
    'https://images.unsplash.com/photo-1486406146926-c627a92ad1ab?w=1200'
  );
}

