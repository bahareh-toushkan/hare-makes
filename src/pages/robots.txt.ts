import type { APIRoute } from 'astro';
import { asset, absolute } from '../lib/i18n';

// /review/ = 의뢰인 확인 페이지, /daily/ = 하루 기록 페이지. 검색 로봇이 들어가지 않게 한다 (페이지에도 noindex가 있음)
export const GET: APIRoute = ({ site }) =>
  new Response(`User-agent: *\nAllow: /\nDisallow: ${asset('review/')}\nDisallow: ${asset('daily/')}\n\nSitemap: ${absolute(asset('sitemap.xml'), site)}\n`, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' }
  });
