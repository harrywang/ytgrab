/**
 * HLS (M3U8) Downloader - ported from yt_dlp/downloader/hls.py
 * Downloads HTTP Live Streaming content by fetching fragments.
 * Pure-JS TS→MP4 transmuxing; FFmpeg is only needed when audio is a separate track.
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { promisify } from 'node:util';
import { FileDownloader } from './common.js';
import { makeRequest } from '../networking/index.js';
import { fixMp4ForQuickTime } from './mp4fix.js';
import { findFFmpeg } from '../postprocessor/ffmpeg.js';
import type { InfoDict } from '../types.js';

const execFileAsync = promisify(execFile);
const MAX_FRAGMENT_ATTEMPTS = 3;

export class HlsFD extends FileDownloader {
  async realDownload(filename: string, infoDict: InfoDict): Promise<boolean> {
    const manifestUrl = (infoDict.url || infoDict.manifest_url) as string | undefined;
    if (!manifestUrl) throw new Error('No HLS manifest URL');
    const audioUrl = infoDict.audio_url as string | undefined;
    const headers = (infoDict.http_headers as Record<string, string>) ?? {};

    const ffmpeg = audioUrl ? findFFmpeg(this._ydl?.params?.ffmpegLocation) : null;
    if (audioUrl && !ffmpeg) {
      throw new Error('FFmpeg is required to merge the audio and video of this format');
    }

    this.ensureDir(filename);
    this.reportDestination(filename);

    this._log('Downloading HLS manifest');
    const video = await this._fetchPlaylist(manifestUrl, headers);
    const audio = audioUrl ? await this._fetchPlaylist(audioUrl, headers) : [];
    const total = video.length + audio.length;
    this._log(`Downloading ${total} fragments`);

    const startTime = Date.now();
    let downloadedBytes = 0;
    let done = 0;

    const fetchAll = async (urls: string[], onData: (data: Buffer) => void): Promise<void> => {
      for (const url of urls) {
        const data = await this._fetchFragment(url, headers, done + 1);
        onData(data);
        downloadedBytes += data.length;
        done++;
        this._hookProgress({
          status: 'downloading',
          downloaded_bytes: downloadedBytes,
          fragment_index: done,
          fragment_count: total,
          elapsed: (Date.now() - startTime) / 1000,
          speed: this.calcSpeed(startTime, Date.now(), downloadedBytes) ?? undefined,
        });
      }
    };

    if (ffmpeg) {
      const videoPart = `${filename}.video.part`;
      const audioPart = `${filename}.audio.part`;
      const mergedPart = `${filename}.part`;
      try {
        for (const [part, urls] of [[videoPart, video], [audioPart, audio]] as const) {
          fs.writeFileSync(part, '');
          await fetchAll(urls, data => fs.appendFileSync(part, data));
        }
        this._log('Merging audio and video');
        await execFileAsync(ffmpeg, [
          '-y', '-v', 'error', '-i', videoPart, '-i', audioPart,
          '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy',
          '-movflags', '+faststart', '-f', 'mp4', mergedPart,
        ]);
        fs.renameSync(mergedPart, filename);
      } finally {
        for (const part of [videoPart, audioPart, mergedPart]) fs.rmSync(part, { force: true });
      }
      this.reportFinished(filename, fs.statSync(filename).size);
      return true;
    }

    const tsChunks: Buffer[] = [];
    await fetchAll(video, data => tsChunks.push(data));

    // Transmux TS→MP4 using toMp4 (pure JS, no FFmpeg)
    const tsData = Buffer.concat(tsChunks);

    if (filename.endsWith('.mp4')) {
      try {
        const toMp4 = (await import('@invintusmedia/tomp4')).default;
        const result = await toMp4(new Uint8Array(tsData));
        const fixed = fixMp4ForQuickTime(Buffer.from(result.data));
        fs.writeFileSync(filename, fixed);
        downloadedBytes = fixed.length;
        this._log('Transmuxed to MP4');
      } catch (err) {
        this._log(`Transmux failed: ${(err as Error).message} - saving raw TS`);
        fs.writeFileSync(filename, tsData);
      }
    } else {
      fs.writeFileSync(filename, tsData);
    }

    this.reportFinished(filename, downloadedBytes);
    return true;
  }

  private async _fetchPlaylist(url: string, headers: Record<string, string>): Promise<string[]> {
    const resp = await makeRequest(url, { headers });
    if (resp.status >= 400) throw new Error(`HTTP Error ${resp.status}`);
    const fragments = this._parseMediaPlaylist(resp.text(), url);
    if (fragments.length === 0) throw new Error('No fragments found in HLS manifest');
    return fragments.map(f => f.url);
  }

  /** A skipped fragment would leave a gap in the file, so retry and then fail. */
  private async _fetchFragment(
    url: string,
    headers: Record<string, string>,
    index: number,
  ): Promise<Buffer> {
    for (let attempt = 1; ; attempt++) {
      let failure: string;
      try {
        const resp = await makeRequest(url, {
          headers: { ...headers, 'Accept-Encoding': 'identity' }, // Don't compress binary TS segments
          timeout: 60000,
        });
        if (resp.status < 400) return resp.body;
        failure = `HTTP Error ${resp.status}`;
        if (resp.status === 403) attempt = MAX_FRAGMENT_ATTEMPTS; // retrying won't help
      } catch (err) {
        failure = (err as Error).message;
      }
      this._log(`Fragment ${index} failed: ${failure}`);
      if (attempt >= MAX_FRAGMENT_ATTEMPTS) throw new Error(failure);
      await new Promise(resolve => setTimeout(resolve, 500 * attempt));
    }
  }

  private _parseMediaPlaylist(manifest: string, baseUrl: string): { url: string; duration: number }[] {
    const fragments: { url: string; duration: number }[] = [];
    const lines = manifest.split('\n');
    let duration = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();

      if (line.startsWith('#EXTINF:')) {
        const match = line.match(/#EXTINF:([\d.]+)/);
        if (match) duration = parseFloat(match[1]);
      } else if (line && !line.startsWith('#')) {
        const fragUrl = line.startsWith('http') ? line : new URL(line, baseUrl).toString();
        fragments.push({ url: fragUrl, duration });
        duration = 0;
      }
    }

    return fragments;
  }
}
