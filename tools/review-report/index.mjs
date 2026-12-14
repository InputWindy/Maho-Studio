// C14 entry point: build and verify a before/after comparison report.
//
// `buildComparisonReport` aligns the frames, verifies every asset byte, writes
// the local page (relative paths + manifest) and the portable single file (all
// approved images inlined), then verifies its own outputs from disk.
// `verifyComparisonReport` re-reads a written report and proves the digests.
//
// Neither function sends anything anywhere: the tool never opens a socket.

import { readFile, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { createContentStore } from '../../host/storage/content_store.mjs';
import { isValidDigest } from '../../src/core/validators.mjs';
import {
  ALIGNMENT_TYPE,
  DISPOSITION_TYPE,
  MANIFEST_TYPE,
  MODE_TYPE_LOCAL,
  MODE_TYPE_PORTABLE,
  PAGE_TYPE,
  REPORT_TYPE,
  REPORT_VERSION,
  REQUEST_TYPE,
  VERIFICATION_TYPE,
} from './constants.mjs';
import {
  buildHtmlDocument,
  extractComparisonData,
  extractEmbeddedImages,
  modeTypeOfDocument,
} from './html_builder.mjs';
import { alignFrames } from './matcher.mjs';
import { normalizeRequest } from './request.mjs';
import {
  ReviewReportError,
  countErrors,
  errorDiagnostic,
  imageTypeOfMimeType,
  imageTypeOfPath,
  listFilesUnder,
  normalizeAssetPath,
  readVerifiedImageFromFile,
  readVerifiedImageFromStore,
  scanHtmlForLeaks,
  scanValueForLeaks,
  warningDiagnostic,
} from './validator.mjs';

const DISCLAIMER =
  '本页只呈现客观对比事实、条件差异与不可比原因；它不计算审美通过分，也不代替独立评审。';

const VERIFICATION_MARKERS = Object.freeze([
  'id="view-select"',
  'id="factor-select"',
  'id="before-select"',
  'id="after-select"',
  'id="wipe-range"',
  'id="zoom-overlay"',
  'data-mode="side"',
  'data-mode="wipe"',
  'data-action="download"',
  'id="comparability-banner"',
  'id="condition-table"',
]);

function emptySummary() {
  return {
    frameCount: 0,
    packagedFrameCount: 0,
    excludedUnapprovedCount: 0,
    rejectedFrameCount: 0,
    groupCount: 0,
    cellCount: 0,
    comparableCellCount: 0,
    incomparableCellCount: 0,
    comparabilityCounts: {},
    missingRevisionIds: [],
  };
}

function envelope(at, statusType, diagnostics, value) {
  return {
    statusType,
    reportType: REPORT_TYPE,
    version: REPORT_VERSION,
    generatedAt: at,
    diagnostics,
    value,
  };
}

function rejectedEnvelope(at, diagnostics, partial = {}) {
  return envelope(at, 'Rejected', diagnostics, {
    requestType: REQUEST_TYPE,
    title: null,
    generatedAt: at,
    revisions: [],
    views: [],
    groups: [],
    images: [],
    summary: emptySummary(),
    local: null,
    portable: null,
    ...partial,
  });
}

async function openContentStore(options) {
  const injected = options.contentStore ?? options.store;
  if (injected !== undefined && injected !== null) {
    return { store: injected, created: false };
  }
  if (typeof options.storeRoot === 'string' && options.storeRoot.length > 0) {
    const store = await createContentStore({ root: resolve(options.storeRoot) });
    return { store, created: true };
  }
  return { store: null, created: false };
}

function rejectedAssetState(diagnostic) {
  return {
    dispositionType: DISPOSITION_TYPE.rejected,
    diagnostics: [diagnostic],
    sha256: null,
    bytes: null,
    mimeType: null,
    width: null,
    height: null,
    packagingPath: null,
    imageBytes: null,
  };
}

async function inspectFrame(frame, context) {
  if (frame.approvedForShare !== true) {
    return {
      dispositionType: DISPOSITION_TYPE.excludedUnapproved,
      diagnostics: [
        warningDiagnostic(
          'report.unapproved-asset',
          `frame ${frame.frameId} is not approved for sharing and is excluded from every bundle`,
          { frameId: frame.frameId, revisionId: frame.revisionId },
        ),
      ],
      sha256: null,
      bytes: null,
      mimeType: null,
      width: null,
      height: null,
      packagingPath: null,
      imageBytes: null,
    };
  }

  const declaredBytes = Number.isSafeInteger(frame.declaredBytes) ? frame.declaredBytes : undefined;
  const declaredSha256 = typeof frame.declaredSha256 === 'string' ? frame.declaredSha256 : undefined;
  const declaredMimeType = typeof frame.declaredMimeType === 'string' ? frame.declaredMimeType : undefined;
  const label = `frame ${frame.frameId}`;

  try {
    if (frame.sourceType === 'Directory') {
      const assetPath = normalizeAssetPath(frame.assetPath, `frames.${frame.frameId}.assetPath`);
      imageTypeOfPath(assetPath);
      const verified = await readVerifiedImageFromFile({
        baseDirectory: context.assetBaseDirectory,
        assetPath,
        mimeType: declaredMimeType,
        sha256: declaredSha256,
        byteLength: declaredBytes,
        label,
      });
      return {
        dispositionType: DISPOSITION_TYPE.packaged,
        diagnostics: [],
        sourcePath: assetPath,
        sha256: verified.sha256,
        bytes: verified.byteLength,
        byteLength: verified.byteLength,
        mimeType: verified.mimeType,
        width: verified.width,
        height: verified.height,
        packagingPath: null,
        imageBytes: verified.bytes,
      };
    }

    if (!isValidDigest(frame.content)) {
      throw new ReviewReportError('report.asset-digest', `${label} must carry a sha256 content digest`);
    }
    if (declaredBytes === undefined) {
      throw new ReviewReportError(
        'report.asset-length',
        `${label} is a ContentStore frame and needs the ArtifactRef byte length`,
      );
    }
    if (context.store === null) {
      throw new ReviewReportError(
        'report.store',
        `${label} reads from the immutable content store but no store root or contentStore was supplied`,
      );
    }
    const reference = { content: frame.content, bytes: declaredBytes, dependencies: [...frame.dependencies] };
    const verified = await readVerifiedImageFromStore({
      store: context.store,
      reference,
      mimeType: declaredMimeType,
      sha256: declaredSha256 ?? frame.content,
      label,
    });
    return {
      dispositionType: DISPOSITION_TYPE.packaged,
      diagnostics: [],
      sourcePath: null,
      sha256: verified.sha256,
      bytes: verified.byteLength,
      byteLength: verified.byteLength,
      mimeType: verified.mimeType,
      width: verified.width,
      height: verified.height,
      packagingPath: null,
      imageBytes: verified.bytes,
    };
  } catch (error) {
    if (error instanceof ReviewReportError) {
      return rejectedAssetState(errorDiagnostic(error.code, error.message, error.details ?? {}));
    }
    // The content store reports its own boundary failures (`content.artifact-corrupt`,
    // `content.artifact-missing`, ...). They are findings about the input, not
    // crashes of this tool, so they become diagnostics as well.
    if (typeof error.code === 'string') {
      return rejectedAssetState(
        errorDiagnostic('report.asset-store', error.message, { storeCode: error.code, frameId: frame.frameId }),
      );
    }
    throw error;
  }
}

function decorateGroups(groups, fileNames) {
  for (const group of groups) {
    for (const cell of group.cells) {
      for (const frame of cell.frames) {
        frame.packagingPath = fileNames.get(frame.frameId) ?? null;
      }
    }
  }
}

function buildPageData({ title, at, normalized, alignment, summary }) {
  const cells = [];
  for (const group of alignment.groups) {
    for (const cell of group.cells) {
      cells.push({
        cellId: cell.cellId,
        groupId: cell.groupId,
        viewId: group.viewId,
        viewLabel: group.viewLabel,
        conditionKey: group.conditionKey,
        factorSignature: cell.factorSignature,
        factorLabel: cell.factorLabel,
        comparabilityType: cell.comparabilityType,
        reasons: cell.reasons,
        frames: cell.frames.map((frame) => ({
          frameId: frame.frameId,
          revisionId: frame.revisionId,
          revisionLabel: frame.revisionLabel,
          roleType: frame.roleType,
          label: frame.label,
          viewId: frame.viewId,
          cameraId: frame.cameraId,
          conditionKey: frame.conditionKey,
          approvedForShare: frame.approvedForShare,
          dispositionType: frame.dispositionType,
          packagingPath: frame.packagingPath,
          sha256: frame.sha256,
          bytes: frame.bytes,
          mimeType: frame.mimeType,
          width: frame.width,
          height: frame.height,
          conditions: frame.conditions,
          conditionFacts: frame.conditionFacts,
        })),
      });
    }
  }

  const views = [];
  const seenViews = new Set();
  for (const group of alignment.groups) {
    if (group.cells.length === 0 || seenViews.has(group.viewId)) continue;
    seenViews.add(group.viewId);
    views.push({ viewId: group.viewId, label: group.viewLabel });
  }
  for (const cell of cells) {
    if (!seenViews.has(cell.viewId)) {
      seenViews.add(cell.viewId);
      views.push({ viewId: cell.viewId, label: cell.viewLabel });
    }
  }

  const firstCell = cells[0] ?? null;
  return {
    pageType: PAGE_TYPE,
    version: REPORT_VERSION,
    modeType: 'Local',
    title,
    generatedAt: at,
    disclaimer: DISCLAIMER,
    revisions: normalized.revisions.map((revision) => ({
      revisionId: revision.revisionId,
      label: revision.label,
      roleType: revision.roleType,
    })),
    views,
    cells,
    summary,
    initialComparabilityType: firstCell === null ? 'MissingFrame' : firstCell.comparabilityType,
    initialReasons: firstCell === null ? [] : firstCell.reasons.map((reason) => reason.message),
  };
}

function summariseVerification(verification) {
  return {
    statusType: verification.statusType,
    verificationType: verification.verificationType,
    modeType: verification.modeType,
    imageCount: verification.checkedImageCount,
    checkedBytes: verification.checkedBytes,
    digestVerificationType: verification.statusType === 'Ok' ? 'Verified' : 'Failed',
    pathSafetyType: 'Enforced',
    leakScanType: verification.statusType === 'Ok' ? 'Passed' : 'Failed',
  };
}

function emptyVerification(modeType, diagnostics) {
  return {
    statusType: 'Rejected',
    verificationType: VERIFICATION_TYPE,
    version: REPORT_VERSION,
    modeType,
    checkedImageCount: 0,
    checkedBytes: 0,
    diagnostics,
    images: [],
  };
}

export async function verifyComparisonReport(reportPath) {
  if (typeof reportPath !== 'string' || reportPath.length === 0) {
    throw new ReviewReportError('report.verify-path', 'verifyComparisonReport needs a report path');
  }
  const target = resolve(reportPath);
  const info = await stat(target).catch(() => null);
  if (info === null) {
    return emptyVerification(null, [
      errorDiagnostic('report.verify-missing', `${basename(target)} does not exist`, {}),
    ]);
  }
  if (info.isDirectory()) return verifyLocalReport(join(target, 'manifest.json'));
  const lower = target.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return verifyPortableReport(target);
  return verifyLocalReport(target);
}

async function verifyLocalReport(manifestPath) {
  const diagnostics = [];
  let manifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch (error) {
    return emptyVerification(MODE_TYPE_LOCAL, [
      errorDiagnostic('report.verify-manifest', `${basename(manifestPath)} is not readable JSON`, {}),
    ]);
  }
  const directory = dirname(manifestPath);
  if (manifest.manifestType !== MANIFEST_TYPE) {
    diagnostics.push(
      errorDiagnostic('report.verify-manifest', `${basename(manifestPath)} is not a ${MANIFEST_TYPE}`, {}),
    );
  }
  if (manifest.modeType !== MODE_TYPE_LOCAL) {
    diagnostics.push(
      errorDiagnostic('report.verify-mode', `${basename(manifestPath)} declares modeType ${manifest.modeType}`, {}),
    );
  }
  diagnostics.push(...scanValueForLeaks(manifest, 'manifest.json'));

  const images = Array.isArray(manifest.images) ? manifest.images : [];
  const declaredPaths = new Set();
  const verifiedImages = [];
  let checkedBytes = 0;
  for (const entry of images) {
    const frameId = typeof entry.frameId === 'string' ? entry.frameId : '(unknown)';
    if (entry.dispositionType !== DISPOSITION_TYPE.packaged) {
      diagnostics.push(
        errorDiagnostic('report.verify-disposition', `manifest image ${frameId} is not a packaged frame`, { frameId }),
      );
      continue;
    }
    if (entry.approvedForShare !== true) {
      diagnostics.push(
        errorDiagnostic('report.verify-unapproved', `manifest image ${frameId} is not marked as approved for sharing`, {
          frameId,
        }),
      );
      continue;
    }
    let assetPath;
    try {
      assetPath = normalizeAssetPath(entry.assetPath, `images.${frameId}.assetPath`);
      if (!assetPath.startsWith('frames/')) {
        throw new ReviewReportError('report.asset-path', `images.${frameId}.assetPath must live under frames/`);
      }
    } catch (error) {
      if (!(error instanceof ReviewReportError)) throw error;
      diagnostics.push(errorDiagnostic(error.code, error.message, { frameId }));
      continue;
    }
    if (declaredPaths.has(assetPath)) {
      diagnostics.push(
        errorDiagnostic('report.verify-duplicate', `manifest lists ${assetPath} more than once`, { frameId }),
      );
      continue;
    }
    declaredPaths.add(assetPath);
    try {
      const verified = await readVerifiedImageFromFile({
        baseDirectory: directory,
        assetPath,
        mimeType: entry.mimeType,
        sha256: entry.sha256,
        byteLength: entry.bytes,
        label: `manifest image ${frameId}`,
      });
      checkedBytes += verified.byteLength;
      verifiedImages.push({
        frameId,
        sha256: verified.sha256,
        bytes: verified.byteLength,
        mimeType: verified.mimeType,
        assetPath,
        verified: true,
      });
    } catch (error) {
      if (!(error instanceof ReviewReportError)) throw error;
      diagnostics.push(errorDiagnostic(error.code, error.message, { frameId }));
    }
  }

  const present = await listFilesUnder(directory, 'frames');
  for (const file of present) {
    if (!declaredPaths.has(file)) {
      diagnostics.push(
        errorDiagnostic('report.verify-orphan', `${file} is present but not listed in the manifest`, { assetPath: file }),
      );
    }
  }
  for (const assetPath of declaredPaths) {
    if (!present.includes(assetPath)) {
      diagnostics.push(
        errorDiagnostic('report.verify-missing-asset', `${assetPath} is listed in the manifest but absent`, {
          assetPath,
        }),
      );
    }
  }

  const htmlPath = join(directory, 'index.html');
  const html = await readFile(htmlPath, 'utf8').catch(() => null);
  if (html === null) {
    diagnostics.push(errorDiagnostic('report.verify-html', 'index.html is missing', {}));
  } else {
    diagnostics.push(...scanHtmlForLeaks(html, 'index.html'));
    if (modeTypeOfDocument(html) !== MODE_TYPE_LOCAL) {
      diagnostics.push(errorDiagnostic('report.verify-mode', 'index.html is not a Local page', {}));
    }
    for (const reference of collectImageSources(html)) {
      if (reference.src === null) continue;
      if (reference.src.startsWith('data:')) {
        diagnostics.push(
          errorDiagnostic('report.verify-embedding', 'index.html carries an embedded payload; the local page uses relative files', {
            frameId: reference.frameId,
          }),
        );
        continue;
      }
      let normalised;
      try {
        normalised = normalizeAssetPath(reference.src, 'index.html image reference');
      } catch (error) {
        if (!(error instanceof ReviewReportError)) throw error;
        diagnostics.push(errorDiagnostic(error.code, error.message, { frameId: reference.frameId }));
        continue;
      }
      if (!declaredPaths.has(normalised)) {
        diagnostics.push(
          errorDiagnostic('report.verify-unlisted', `index.html references ${normalised}, which the manifest does not list`, {
            frameId: reference.frameId,
          }),
        );
      }
    }
    try {
      const pageData = extractComparisonData(html);
      diagnostics.push(...scanValueForLeaks(pageData, 'index.html page data'));
      const pageFrameIds = new Set();
      for (const cell of pageData.cells ?? []) {
        for (const frame of cell.frames ?? []) pageFrameIds.add(frame.frameId);
      }
      for (const entry of verifiedImages) {
        if (!pageFrameIds.has(entry.frameId)) {
          diagnostics.push(
            errorDiagnostic('report.verify-unlisted', `image ${entry.frameId} is not described by the page data`, {
              frameId: entry.frameId,
            }),
          );
        }
      }
    } catch (error) {
      if (!(error instanceof ReviewReportError)) throw error;
      diagnostics.push(errorDiagnostic(error.code, error.message, {}));
    }
  }

  return {
    statusType: diagnostics.length === 0 ? 'Ok' : 'Rejected',
    verificationType: VERIFICATION_TYPE,
    version: REPORT_VERSION,
    modeType: MODE_TYPE_LOCAL,
    checkedImageCount: verifiedImages.length,
    checkedBytes,
    diagnostics,
    images: verifiedImages,
  };
}

function collectImageSources(html) {
  const references = [];
  const pattern = /<img\b[^>]*>/gi;
  let match;
  while ((match = pattern.exec(html)) !== null) {
    const tag = match[0];
    const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const idMatch = /\bdata-frame-id\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    references.push({
      src: srcMatch === null ? null : srcMatch[1] ?? srcMatch[2] ?? '',
      frameId: idMatch === null ? null : idMatch[1] ?? idMatch[2] ?? null,
    });
  }
  return references;
}

async function verifyPortableReport(portablePath) {
  const diagnostics = [];
  const html = await readFile(portablePath, 'utf8').catch(() => null);
  if (html === null) {
    return emptyVerification(MODE_TYPE_PORTABLE, [
      errorDiagnostic('report.verify-html', `${basename(portablePath)} is not readable`, {}),
    ]);
  }
  const label = basename(portablePath);
  if (modeTypeOfDocument(html) !== MODE_TYPE_PORTABLE) {
    diagnostics.push(errorDiagnostic('report.verify-mode', `${label} is not a PortableSingleFile page`, {}));
  }
  diagnostics.push(...scanHtmlForLeaks(html, label));

  let pageData = null;
  try {
    pageData = extractComparisonData(html);
    diagnostics.push(...scanValueForLeaks(pageData, 'embedded metadata'));
  } catch (error) {
    if (!(error instanceof ReviewReportError)) throw error;
    diagnostics.push(errorDiagnostic(error.code, error.message, {}));
  }

  for (const marker of VERIFICATION_MARKERS) {
    if (!html.includes(marker)) {
      diagnostics.push(
        errorDiagnostic('report.portable-interaction', `${label} is missing the interaction hook ${marker}`, {
          marker,
        }),
      );
    }
  }

  const expected = new Map();
  if (pageData !== null) {
    for (const cell of pageData.cells ?? []) {
      for (const frame of cell.frames ?? []) {
        expected.set(frame.frameId, frame);
        if (frame.approvedForShare !== true) {
          diagnostics.push(
            errorDiagnostic('report.verify-unapproved', `frame ${frame.frameId} is not approved for sharing`, {
              frameId: frame.frameId,
            }),
          );
        }
        if (frame.dispositionType !== DISPOSITION_TYPE.packaged) {
          diagnostics.push(
            errorDiagnostic('report.verify-disposition', `frame ${frame.frameId} is not a packaged frame`, {
              frameId: frame.frameId,
            }),
          );
        }
      }
    }
  }

  let extracted;
  try {
    extracted = extractEmbeddedImages(html);
  } catch (error) {
    if (!(error instanceof ReviewReportError)) throw error;
    diagnostics.push(errorDiagnostic(error.code, error.message, {}));
    extracted = [];
  }

  const verifiedImages = [];
  const seen = new Set();
  let checkedBytes = 0;
  for (const image of extracted) {
    const frameId = image.frameId;
    if (frameId === null) {
      diagnostics.push(errorDiagnostic('report.verify-embedding', `${label} has an image without a frame identity`, {}));
      continue;
    }
    if (seen.has(frameId)) {
      diagnostics.push(errorDiagnostic('report.verify-duplicate', `${label} embeds ${frameId} more than once`, { frameId }));
      continue;
    }
    seen.add(frameId);
    const frame = expected.get(frameId);
    if (frame === undefined) {
      diagnostics.push(
        errorDiagnostic('report.verify-unexpected', `${label} embeds ${frameId}, which the metadata does not describe`, {
          frameId,
        }),
      );
      continue;
    }
    if (image.declaredSha256 !== null && image.declaredSha256 !== frame.sha256) {
      diagnostics.push(
        errorDiagnostic('report.verify-digest', `image ${frameId} carries a tag digest that disagrees with the metadata`, {
          frameId,
        }),
      );
    }
    if (image.declaredByteLength !== null && image.declaredByteLength !== frame.bytes) {
      diagnostics.push(
        errorDiagnostic('report.verify-length', `image ${frameId} carries a tag length that disagrees with the metadata`, {
          frameId,
        }),
      );
    }
    if (image.sha256 !== frame.sha256) {
      diagnostics.push(
        errorDiagnostic('report.verify-digest', `image ${frameId} hashes to ${image.sha256}, not ${frame.sha256}`, {
          frameId,
        }),
      );
      continue;
    }
    if (image.byteLength !== frame.bytes) {
      diagnostics.push(
        errorDiagnostic('report.verify-length', `image ${frameId} is ${image.byteLength} bytes, not ${frame.bytes}`, {
          frameId,
        }),
      );
      continue;
    }
    if (image.mimeType !== frame.mimeType) {
      diagnostics.push(
        errorDiagnostic('report.verify-mime', `image ${frameId} is ${image.mimeType}, not ${frame.mimeType}`, {
          frameId,
        }),
      );
      continue;
    }
    checkedBytes += image.byteLength;
    verifiedImages.push({
      frameId,
      sha256: image.sha256,
      bytes: image.byteLength,
      mimeType: image.mimeType,
      verified: true,
    });
  }

  for (const [frameId] of expected) {
    if (!seen.has(frameId)) {
      diagnostics.push(
        errorDiagnostic('report.verify-missing-image', `${label} does not embed the packaged frame ${frameId}`, { frameId }),
      );
    }
  }

  return {
    statusType: diagnostics.length === 0 ? 'Ok' : 'Rejected',
    verificationType: VERIFICATION_TYPE,
    version: REPORT_VERSION,
    modeType: MODE_TYPE_PORTABLE,
    checkedImageCount: verifiedImages.length,
    checkedBytes,
    diagnostics,
    images: verifiedImages,
  };
}

export async function buildComparisonReport(options = {}) {
  const at = options.at === undefined ? new Date().toISOString() : options.at;
  const diagnostics = [];

  let normalized;
  let assetBaseDirectory = options.assetRoot === undefined ? null : resolve(options.assetRoot);
  try {
    let raw;
    if (typeof options.input === 'string') {
      const requestPath = resolve(options.input);
      raw = JSON.parse(await readFile(requestPath, 'utf8'));
      if (assetBaseDirectory === null) assetBaseDirectory = dirname(requestPath);
    } else if (options.input !== null && typeof options.input === 'object') {
      raw = options.input;
    } else {
      throw new ReviewReportError('report.request', 'options.input must be a request object or a JSON file path');
    }
    normalized = normalizeRequest(raw);
  } catch (error) {
    if (!(error instanceof ReviewReportError)) throw error;
    return rejectedEnvelope(at, [errorDiagnostic(error.code, error.message, error.details ?? {})]);
  }

  if (assetBaseDirectory === null && normalized.frames.some((frame) => frame.sourceType === 'Directory')) {
    return rejectedEnvelope(at, [
      errorDiagnostic('report.asset-root', 'Directory frames need options.assetRoot or an input file path'),
    ]);
  }

  const opened = await openContentStore(options);
  const assetStates = new Map();
  try {
    for (const frame of normalized.frames) {
      const state = await inspectFrame(frame, { assetBaseDirectory, store: opened.store });
      assetStates.set(frame.frameId, state);
      diagnostics.push(...state.diagnostics);
    }
  } finally {
    if (opened.created && typeof opened.store.close === 'function') await opened.store.close();
  }

  const packagedFrames = normalized.frames.filter(
    (frame) => assetStates.get(frame.frameId).dispositionType === DISPOSITION_TYPE.packaged,
  );
  const fileNames = new Map();
  for (const frame of packagedFrames) {
    const asset = assetStates.get(frame.frameId);
    const extension = imageTypeOfMimeType(asset.mimeType).extension;
    asset.packagingPath = `frames/${frame.frameId}${extension}`;
    fileNames.set(frame.frameId, asset.packagingPath);
  }

  const enrichedFrames = normalized.frames.map((frame) => ({ ...frame, asset: assetStates.get(frame.frameId) }));
  const alignment = alignFrames({
    frames: enrichedFrames,
    revisions: normalized.revisions,
    views: normalized.views,
    viewsDeclared: normalized.viewsDeclared,
  });
  diagnostics.push(...alignment.diagnostics);
  decorateGroups(alignment.groups, fileNames);

  const excluded = normalized.frames.filter(
    (frame) => assetStates.get(frame.frameId).dispositionType === DISPOSITION_TYPE.excludedUnapproved,
  );
  const rejectedFrames = normalized.frames.filter(
    (frame) => assetStates.get(frame.frameId).dispositionType === DISPOSITION_TYPE.rejected,
  );

  if (excluded.length > 0) {
    diagnostics.push(
      warningDiagnostic(
        'report.unapproved-assets-excluded',
        `${excluded.length} frame(s) are not approved for sharing: ${excluded.map((frame) => frame.frameId).join(', ')}`,
        { frameIds: excluded.map((frame) => frame.frameId) },
      ),
    );
  }

  const summary = {
    ...alignment.summary,
    frameCount: normalized.frames.length,
    packagedFrameCount: packagedFrames.length,
    excludedUnapprovedCount: excluded.length,
    rejectedFrameCount: rejectedFrames.length,
  };

  if (countErrors(diagnostics) > 0) {
    return rejectedEnvelope(at, diagnostics, {
      title: normalized.title,
      revisions: normalized.revisions.map((revision) => ({
        revisionId: revision.revisionId,
        label: revision.label,
        roleType: revision.roleType,
      })),
      views: normalized.views.map((view) => ({ viewId: view.viewId, cameraId: view.cameraId, label: view.label })),
      groups: alignment.groups,
      summary,
    });
  }

  const pageData = buildPageData({ title: normalized.title, at, normalized, alignment, summary });

  const outcome = envelope(at, 'Ok', diagnostics, {
    requestType: REQUEST_TYPE,
    title: normalized.title,
    generatedAt: at,
    revisions: pageData.revisions,
    views: normalized.views.map((view) => ({
      viewId: view.viewId,
      cameraId: view.cameraId,
      label: view.label,
      declared: view.declared === true,
    })),
    alignmentType: ALIGNMENT_TYPE,
    groups: alignment.groups,
    images: [],
    summary,
    local: null,
    portable: null,
  });

  const manifest = {
    manifestType: MANIFEST_TYPE,
    version: REPORT_VERSION,
    modeType: MODE_TYPE_LOCAL,
    title: normalized.title,
    generatedAt: at,
    requestType: REQUEST_TYPE,
    disclaimer: DISCLAIMER,
    revisions: pageData.revisions,
    views: outcome.value.views,
    summary,
    conditionKeysType: 'FlatFacts',
    groups: alignment.groups,
    images: [],
    incomparabilityWarnings: alignment.groups.flatMap((group) =>
      group.cells
        .filter((cell) => cell.comparabilityType !== 'Comparable')
        .map((cell) => ({
          groupId: cell.groupId,
          cellId: cell.cellId,
          viewId: group.viewId,
          conditionKey: group.conditionKey,
          factorSignature: cell.factorSignature,
          comparabilityType: cell.comparabilityType,
          reasons: cell.reasons.map((reason) => ({
            reasonType: reason.reasonType,
            reasonCode: reason.reasonCode,
            field: reason.field ?? null,
            message: reason.message,
          })),
        })),
    ),
    warnings: diagnostics.filter((entry) => entry.severityType === 'Warning'),
  };

  if (options.outDir !== undefined) {
    const outDir = resolve(options.outDir);
    const local = await writeLocalOutput({
      outDir,
      pageData,
      manifest,
      packagedFrames,
      assetStates,
      diagnostics,
    });
    outcome.value.local = local;
  }

  if (options.portableOut !== undefined) {
    if (excluded.length > 0) {
      diagnostics.push(
        errorDiagnostic(
          'report.portable-refused',
          `the portable bundle was refused because ${excluded.length} frame(s) are not approved for sharing`,
          { frameIds: excluded.map((frame) => frame.frameId) },
        ),
      );
    } else {
      const portable = await writePortableOutput({
        portableOut: resolve(options.portableOut),
        pageData,
        packagedFrames,
        assetStates,
        diagnostics,
      });
      outcome.value.portable = portable;
    }
  }

  outcome.value.images = (outcome.value.local === null ? [] : manifest.images.map((entry) => ({ ...entry })))
    .concat(outcome.value.portable === null ? [] : outcome.value.portable.images ?? []);
  outcome.diagnostics = diagnostics;
  outcome.statusType = countErrors(diagnostics) > 0 ? 'Rejected' : 'Ok';
  return outcome;
}

async function writeLocalOutput({ outDir, pageData, manifest, packagedFrames, assetStates, diagnostics }) {
  const framesDir = join(outDir, 'frames');
  await rm(framesDir, { recursive: true, force: true });
  await mkdir(framesDir, { recursive: true });

  const imageSources = new Map();
  for (const frame of packagedFrames) {
    const asset = assetStates.get(frame.frameId);
    const target = join(outDir, ...asset.packagingPath.split('/'));
    await writeFile(target, asset.imageBytes);
    imageSources.set(frame.frameId, asset.packagingPath);
  }

  const html = buildHtmlDocument({ modeType: MODE_TYPE_LOCAL, pageData, imageSources });
  const manifestPath = join(outDir, 'manifest.json');

  const imageEntries = packagedFrames.map((frame) => {
    const asset = assetStates.get(frame.frameId);
    return {
      frameId: frame.frameId,
      revisionId: frame.revisionId,
      viewId: frame.viewId,
      conditionKey: frame.conditionKey,
      label: frame.label,
      assetPath: asset.packagingPath,
      sha256: asset.sha256,
      bytes: asset.byteLength,
      mimeType: asset.mimeType,
      width: asset.width,
      height: asset.height,
      conditions: frame.conditions,
      conditionFacts: frame.conditionFacts,
      dispositionType: DISPOSITION_TYPE.packaged,
      approvedForShare: true,
    };
  });
  manifest.images = imageEntries;
  manifest.verification = null;

  const leakDiagnostics = scanValueForLeaks(manifest, 'manifest');
  if (leakDiagnostics.length > 0) {
    diagnostics.push(...leakDiagnostics);
    return null;
  }

  await writeFile(join(outDir, 'index.html'), html, 'utf8');
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  let verification = await verifyComparisonReport(outDir);
  if (verification.statusType === 'Ok') {
    manifest.verification = summariseVerification(verification);
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    verification = await verifyComparisonReport(outDir);
  }
  for (const entry of verification.diagnostics) diagnostics.push(entry);

  return {
    modeType: MODE_TYPE_LOCAL,
    directoryLabel: basename(outDir),
    htmlFile: 'index.html',
    manifestFile: 'manifest.json',
    images: imageEntries.map((entry) => ({
      frameId: entry.frameId,
      sha256: entry.sha256,
      bytes: entry.bytes,
      mimeType: entry.mimeType,
      assetPath: entry.assetPath,
      verified: verification.statusType === 'Ok',
    })),
    verification,
  };
}

async function writePortableOutput({ portableOut, pageData, packagedFrames, assetStates, diagnostics }) {
  const imageSources = new Map();
  for (const frame of packagedFrames) {
    const asset = assetStates.get(frame.frameId);
    imageSources.set(frame.frameId, `data:${asset.mimeType};base64,${asset.imageBytes.toString('base64')}`);
  }
  const html = buildHtmlDocument({ modeType: MODE_TYPE_PORTABLE, pageData, imageSources });
  await mkdir(dirname(portableOut), { recursive: true });
  await writeFile(portableOut, html, 'utf8');

  let verification = await verifyComparisonReport(portableOut);
  if (verification.statusType !== 'Ok') {
    await rm(portableOut, { force: true });
    for (const entry of verification.diagnostics) diagnostics.push(entry);
    return null;
  }
  for (const entry of verification.diagnostics) diagnostics.push(entry);

  return {
    modeType: MODE_TYPE_PORTABLE,
    fileLabel: basename(portableOut),
    byteLength: Buffer.byteLength(html, 'utf8'),
    images: packagedFrames.map((frame) => {
      const asset = assetStates.get(frame.frameId);
      return {
        frameId: frame.frameId,
        sha256: asset.sha256,
        bytes: asset.byteLength,
        mimeType: asset.mimeType,
        verified: true,
      };
    }),
    verification,
  };
}

export { alignFrames } from './matcher.mjs';
export { normalizeRequest } from './request.mjs';
export {
  buildHtmlDocument,
  encodeJsonForScript,
  escapeHtml,
  extractComparisonData,
  extractEmbeddedImages,
  modeTypeOfDocument,
} from './html_builder.mjs';
export {
  ReviewReportError,
  countErrors,
  detectImageType,
  errorDiagnostic,
  infoDiagnostic,
  normalizeAssetPath,
  readVerifiedImageFromFile,
  readVerifiedImageFromStore,
  scanHtmlForLeaks,
  scanValueForLeaks,
  verifyImageBytes,
  warningDiagnostic,
} from './validator.mjs';
export * from './constants.mjs';
