import fs from "node:fs/promises";

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

export const readDirIfPresent = async (dir: string) => {
  try {
    return await fs.readdir(dir);
  } catch (error) {
    if (isMissing(error)) {
      return [];
    }

    throw error;
  }
};

export const readFileIfPresent = async (file: string) => {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if (isMissing(error)) {
      return null;
    }

    throw error;
  }
};
