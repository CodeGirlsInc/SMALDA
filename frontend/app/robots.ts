import { MetadataRoute } from 'next';
import { routing } from '@/i18n/routing';
import { getSiteUrl } from '@/lib/site-url';

export default function robots(): MetadataRoute.Robots {
  const protectedPaths = [
    '/documents',
    '/admin',
    '/map',
    '/settings',
    '/profile',
    '/reports',
    '/disputes',
    '/2fa',
  ];

  const disallowedPaths: string[] = ['/api/'];

  for (const locale of routing.locales) {
    const localePrefix =
      locale === routing.defaultLocale ? '' : `/${locale}`;
    disallowedPaths.push(`${localePrefix}/verify/`);
    for (const path of protectedPaths) {
      disallowedPaths.push(`${localePrefix}${path}/`);
    }
  }

  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: disallowedPaths,
      },
    ],
    sitemap: `${getSiteUrl()}/sitemap.xml`,
  };
}
