import {classifyFailure, serverErrorMessage} from './http-failure';

describe('http-failure (#782)', () => {
  it('counts no answer and gateway errors as "not answering"', () => {
    for (const status of [0, 502, 503, 504]) {
      expect(classifyFailure(status)).toBe('not-answering');
    }
  });

  it('counts other 5xx as a server error', () => {
    expect(classifyFailure(500)).toBe('server-error');
    expect(classifyFailure(501)).toBe('server-error');
  });

  it('leaves 2xx, 4xx for the page that asked', () => {
    for (const status of [200, 400, 401, 403, 404, 409]) {
      expect(classifyFailure(status)).toBe('none');
    }
  });

  it('names the failed path without its query string', () => {
    expect(serverErrorMessage('http://x/api/secure/resource/fhir?token=abc')).toContain('/api/secure/resource/fhir');
    expect(serverErrorMessage('http://x/api/secure/resource/fhir?token=abc')).not.toContain('token');
  });
});
