export function isGitHubRateLimited(response: Response, message?: string): boolean {
  if (response.status === 429) return true;
  if (response.status !== 403) return false;
  return response.headers.get('x-ratelimit-remaining')?.trim() === '0' ||
    response.headers.get('retry-after') != null ||
    message?.toLowerCase().includes('rate limit') === true;
}
