// GitHub lists at most 3,000 of a commit's files, across pages.
export const COMMIT_MAX_LISTED_FILES = 3000;
// A file whose patch GitHub leaves out is fetched whole to rebuild it, so its size is capped.
export const MISSING_PATCH_MAX_FILE_BYTES = 10 * 1024 * 1024;
