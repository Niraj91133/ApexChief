import { NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { getArticles, saveArticles } from '@/data/db';
import { getCategorySlug } from '@/data/categories';
import { Article } from '@/types';
import { uploadImage } from '@/lib/imagekit';
import {
  getArticlesFromDB,
  getCachedArticleSummaries,
  invalidateArticlesCache,
  primeArticleCache,
  saveArticleInDB,
  saveArticleSeoOverrideInDB,
  sanitizeImageForTransfer,
  deleteArticleRecordsFromDB,
  updateArticleStatusInDB,
} from '@/lib/supabaseService';

export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
};

function normalizeSlugInput(rawSlug: string | undefined, title: string): string {
  if (!rawSlug || !rawSlug.trim()) {
    return (
      title
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, '')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '')
        .trim() || `story-${Date.now()}`
    );
  }
  return rawSlug.trim().replace(/^-+|-+$/g, '') || `story-${Date.now()}`;
}

function revalidateArticlePaths(items: Array<{ slug?: string; category?: string }>) {
  try {
    revalidatePath('/');
    revalidatePath('/news');
    revalidatePath('/category');
    revalidatePath('/admin');
    revalidatePath('/sitemap.xml');
    revalidatePath('/[category]/[slug]', 'page');
    revalidatePath('/category/[slug]', 'page');
    revalidatePath('/news/[slug]', 'page');
    revalidatePath('/', 'layout');
    for (const item of items) {
      const catSlug = getCategorySlug(item?.category || 'Business');
      revalidatePath(`/category/${catSlug}`);
      if (item?.slug) {
        revalidatePath(`/${catSlug}/${item.slug}`);
        revalidatePath(`/news/${item.slug}`);
      }
    }
  } catch { }
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const mode =
    searchParams.get('mode') ||
    (searchParams.get('ticker') === '1'
      ? 'ticker'
      : searchParams.get('summary') === '1'
        ? 'summary'
        : 'full');

  if (mode === 'ticker') {
    const summaries = await getCachedArticleSummaries();
    const breaking = summaries.filter((a) => a.isBreaking);
    const pool = breaking.length > 0 ? breaking.slice(0, 6) : summaries.slice(0, 5);
    const minimal = pool.map((a) => ({
      id: a.id,
      slug: a.slug,
      title: a.title,
      category: a.category,
      tag: a.tag,
      isBreaking: a.isBreaking,
    }));
    return NextResponse.json(minimal, {
      headers: {
        'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=60',
      },
    });
    return NextResponse.json(minimal, { headers: NO_STORE_HEADERS });
  }

  if (mode === 'summary') {
    const summaries = await getCachedArticleSummaries();
    return NextResponse.json(summaries, {
      headers: {
        'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=60',
      },
    });
    return NextResponse.json(summaries, { headers: NO_STORE_HEADERS });
  }

  // Full articles payload (used by Admin panel)
  const dbArticles = await getArticlesFromDB();
  if (dbArticles && dbArticles.length > 0) {
    return NextResponse.json(dbArticles);
    return NextResponse.json(dbArticles, { headers: NO_STORE_HEADERS });
  }

  // Fallback to local files
  const articles = getArticles();
  return NextResponse.json(articles);
  return NextResponse.json(articles, { headers: NO_STORE_HEADERS });
}

async function handleSaveArticleRequest(request: Request, successStatus: number) {
  try {
    const body = await request.json();
    const previousSlug = typeof body?.previousSlug === 'string' ? body.previousSlug.trim() : '';
    const rawArticle: Article = { ...(body || {}) };
    delete (rawArticle as any).previousSlug;

    if (!rawArticle.title || !String(rawArticle.title).trim()) {
      return NextResponse.json({ error: 'Missing article title' }, { status: 400 });
    }

    rawArticle.title = String(rawArticle.title).trim();
    rawArticle.slug = normalizeSlugInput(rawArticle.slug, rawArticle.title);
    if (!rawArticle.id) {
      rawArticle.id = rawArticle.slug;
    }

    // Auto-intercept base64 featured images and upload to ImageKit CDN
    if (rawArticle.image && typeof rawArticle.image === 'string' && rawArticle.image.startsWith('data:image/')) {
      try {
        const ext = rawArticle.image.includes('image/png') ? 'png' : (rawArticle.image.includes('image/webp') ? 'webp' : 'jpg');
        const uploadResult = await uploadImage(rawArticle.image, `${rawArticle.slug}.${ext}`, '/articles');
        if (uploadResult.success && uploadResult.url) {
          rawArticle.image = uploadResult.url;
        }
      } catch (imgErr) {
        console.warn('Auto upload featured image to ImageKit failed:', imgErr);
      }
    }

    // Auto-intercept base64 inline images inside article content and replace with CDN URLs
    if (rawArticle.content && typeof rawArticle.content === 'string' && rawArticle.content.includes('data:image/')) {
      const matches = [...rawArticle.content.matchAll(/data:image\/([a-zA-Z0-9+.-]+);base64,([a-zA-Z0-9+/=]+)/g)];
      for (let i = 0; i < matches.length; i++) {
        const fullMatch = matches[i][0];
        const ext = matches[i][1].includes('png') ? 'png' : (matches[i][1].includes('webp') ? 'webp' : 'jpg');
        try {
          const ikRes = await uploadImage(fullMatch, `${rawArticle.slug}-inline-${Date.now()}-${i + 1}.${ext}`, '/articles/inline');
          if (ikRes.success && ikRes.url) {
            rawArticle.content = rawArticle.content.replaceAll(fullMatch, ikRes.url);
          }
        } catch (e) {
          console.warn('Auto upload inline content image failed:', e);
        }
      }
    }

    // Sanitize paragraphs array so base64 strings are never duplicated in database
    if (Array.isArray(rawArticle.paragraphs)) {
      rawArticle.paragraphs = rawArticle.paragraphs
        .map((p) => (typeof p === 'string' ? p.replace(/data:image\/[a-zA-Z0-9+.-]+;base64,[a-zA-Z0-9+/=]+/g, '').trim() : p))
        .filter((p) => typeof p === 'string' && p.length > 0 && p.length < 50000);
    }

    // 1. Save to Supabase first so DB state is authoritative before cache revalidation
    const dbResult = await saveArticleInDB(rawArticle, previousSlug || undefined);

    // 2. Backup to local JSON (best effort; serverless environments may be read-only)
    let localSaved = false;
    let localPrevCategory: string | undefined;
    try {
      const articles = getArticles();
      const existingIndex = articles.findIndex(
        (art) =>
          (rawArticle.id && art.id === rawArticle.id) ||
          (previousSlug && art.slug === previousSlug) ||
          art.slug === rawArticle.slug
      );

      let updatedList: Article[];
      if (existingIndex !== -1) {
        localPrevCategory = articles[existingIndex].category;
        articles[existingIndex] = { ...articles[existingIndex], ...rawArticle };
        updatedList = [...articles];
      } else {
        updatedList = [rawArticle, ...articles];
      }
      localSaved = saveArticles(updatedList);
    } catch { }

    if (!dbResult.saved && !localSaved) {
      return NextResponse.json(
        { error: dbResult.error || 'Failed to persist story to database' },
        { status: 500 }
      );
    }

    const savedSlug = dbResult.slug || rawArticle.slug;
    const savedCategory = dbResult.category || rawArticle.category || 'Business';

    // Persist per-article SEO metadata overrides into site_settings registry (zero schema migration needed)
    const seoMetaTitle = typeof rawArticle.metaTitle === 'string' ? rawArticle.metaTitle.trim() : '';
    const seoMetaDesc = typeof rawArticle.metaDescription === 'string' ? rawArticle.metaDescription.trim() : '';
    const seoPrimaryKw =
      (typeof rawArticle.primaryKeyword === 'string' && rawArticle.primaryKeyword.trim()) ||
      (typeof rawArticle.focusKeyword === 'string' && rawArticle.focusKeyword.trim()) ||
      '';
    const seoSecondaryKw = typeof rawArticle.secondaryKeywords === 'string' ? rawArticle.secondaryKeywords.trim() : '';
    const seoKeywords =
      typeof rawArticle.keywords === 'string'
        ? rawArticle.keywords.trim()
        : Array.isArray(rawArticle.keywords)
        ? (rawArticle.keywords as unknown as string[]).map((k) => String(k).trim()).filter(Boolean).join(', ')
        : '';
    const seoImageAlt = typeof rawArticle.imageAlt === 'string' ? rawArticle.imageAlt.trim() : '';
    if (seoMetaTitle || seoMetaDesc || seoPrimaryKw || seoSecondaryKw || seoKeywords || seoImageAlt) {
      await saveArticleSeoOverrideInDB(
        savedSlug,
        {
          metaTitle: seoMetaTitle || undefined,
          metaDescription: seoMetaDesc || undefined,
          primaryKeyword: seoPrimaryKw || undefined,
          secondaryKeywords: seoSecondaryKw || undefined,
          keywords: seoKeywords || (seoPrimaryKw && seoSecondaryKw ? `${seoPrimaryKw}, ${seoSecondaryKw}` : seoPrimaryKw || undefined),
          imageAlt: seoImageAlt || undefined,
        },
        dbResult.previousSlug || previousSlug || undefined
      ).catch(() => false);
    }

    const revalidationTargets: Array<{ slug?: string; category?: string }> = [
      { slug: savedSlug, category: savedCategory },
    ];
    if (dbResult.previousSlug || previousSlug) {
      revalidationTargets.push({
        slug: dbResult.previousSlug || previousSlug,
        category: dbResult.previousCategory || localPrevCategory || savedCategory,
      });
    } else if (dbResult.previousCategory || localPrevCategory) {
      revalidationTargets.push({
        slug: savedSlug,
        category: dbResult.previousCategory || localPrevCategory,
      });
    }
    invalidateArticlesCache(savedSlug);
    revalidateArticlePaths(revalidationTargets);

    const responseArticle: Article = {
      ...rawArticle,
      id: dbResult.id || rawArticle.id,
      slug: savedSlug,
      category: savedCategory,
      image: sanitizeImageForTransfer(
        rawArticle.image,
        savedSlug,
        dbResult.updatedAt || new Date().toISOString()
      ),
    };

    return NextResponse.json(responseArticle, { status: successStatus, headers: NO_STORE_HEADERS });
  } catch (err: any) {
    console.error('Save article error:', err);
    return NextResponse.json({ error: err?.message || 'Invalid payload' }, { status: 400 });
  }
}

export async function POST(request: Request) {
  return handleSaveArticleRequest(request, 201);
}

export async function PUT(request: Request) {
  return handleSaveArticleRequest(request, 200);
}

export async function PATCH(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const slug = typeof body?.slug === 'string' ? body.slug.trim() : '';
    const id = typeof body?.id === 'string' ? body.id.trim() : '';
    const status = typeof body?.status === 'string' ? body.status.trim() : '';

    if ((!slug && !id) || !status) {
      return NextResponse.json({ error: 'Missing slug/id or status' }, { status: 400 });
    }

    const dbRes = await updateArticleStatusInDB(slug, id, status);
    const affected: Array<{ slug: string; category?: string }> = [...dbRes.affected];

    try {
      const articles = getArticles();
      let changed = false;
      const updated = articles.map((art) => {
        if ((id && art.id === id) || (slug && art.slug === slug)) {
          changed = true;
          affected.push({ slug: art.slug, category: art.category });
          return { ...art, status };
        }
        return art;
      });
      if (changed) saveArticles(updated);
    } catch { }

    invalidateArticlesCache(slug || id);
    if (!dbRes.updated && affected.length === 0) {
      return NextResponse.json({ error: 'Story not found in database' }, { status: 404 });
    }

    revalidateArticlePaths(affected);
    return NextResponse.json({ message: 'Status updated successfully', status });
  } catch {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }
}

export async function DELETE(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    let id = searchParams.get('id')?.trim() || '';
    let slug = searchParams.get('slug')?.trim() || '';

    if (!id && !slug) {
      const body = await request.json().catch(() => null);
      if (body && typeof body === 'object') {
        id = typeof body.id === 'string' ? body.id.trim() : '';
        slug = typeof body.slug === 'string' ? body.slug.trim() : '';
      }
    }

    if (!id && !slug) {
      return NextResponse.json({ error: 'Missing article identifier (id or slug)' }, { status: 400 });
    }

    const dbResult = await deleteArticleRecordsFromDB(slug || null, id || null);
    if (!dbResult.deleted) {
      return NextResponse.json({ error: 'Failed to delete story from database' }, { status: 500 });
    }

    const affected: Array<{ slug: string; category?: string }> = [...dbResult.affected];
    try {
      const articles = getArticles();
      const filtered = articles.filter((art) => {
        const match =
          (id && (art.id === id || art.slug === id)) ||
          (slug && (art.slug === slug || art.id === slug));
        if (match) {
          affected.push({ slug: art.slug, category: art.category });
          return false;
        }
        return true;
      });
      if (filtered.length !== articles.length) {
        saveArticles(filtered);
      }
    } catch { }

    if (slug) invalidateArticlesCache(slug);
    if (id && id !== slug) invalidateArticlesCache(id);
    if (affected.length === 0 && slug) {
      affected.push({ slug, category: searchParams.get('category') || 'Business' });
    }
    revalidateArticlePaths(affected);

    return NextResponse.json({ message: 'Article deleted successfully', affectedCount: affected.length });
  } catch (e) {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }
}
