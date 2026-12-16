// Pull Request anlegen/vorschauen/mergen ueber die GitHub-REST-API. Das Token
// (GITHUB_TOKEN, siehe repo.js) darf nichts anderes als GITHUB_REPO.
import { GITHUB_REPO } from './repo.js';

const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const API = 'https://api.github.com';

async function gh(path, options = {}) {
  const res = await fetch(`${API}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    throw new Error(`GitHub API ${options.method || 'GET'} ${path} -> ${res.status}: ${JSON.stringify(data)}`);
  }
  return data;
}

async function prAnlegen({ titel, branch, body }) {
  const pr = await gh(`/repos/${GITHUB_REPO}/pulls`, {
    method: 'POST',
    body: JSON.stringify({ title: titel, head: branch, base: 'main', body, maintainer_can_modify: true }),
  });
  return { nummer: pr.number, url: pr.html_url, head_sha: pr.head.sha };
}

async function prLesen(nummer) {
  const pr = await gh(`/repos/${GITHUB_REPO}/pulls/${nummer}`);
  return { nummer: pr.number, url: pr.html_url, head_sha: pr.head.sha, branch: pr.head.ref, zustand: pr.state, mergebar: pr.mergeable };
}

async function prDateien(nummer) {
  const dateien = await gh(`/repos/${GITHUB_REPO}/pulls/${nummer}/files?per_page=100`);
  return dateien.map((d) => ({ datei: d.filename, status: d.status, zusaetze: d.additions, loeschungen: d.deletions }));
}

async function prMergen({ nummer, headSha, nachricht }) {
  const ergebnis = await gh(`/repos/${GITHUB_REPO}/pulls/${nummer}/merge`, {
    method: 'PUT',
    body: JSON.stringify({ merge_method: 'merge', sha: headSha, commit_title: nachricht }),
  });
  return { sha: ergebnis.sha, gemergt: ergebnis.merged, nachricht: ergebnis.message };
}

export { prAnlegen, prLesen, prDateien, prMergen };
