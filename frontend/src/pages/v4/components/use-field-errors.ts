import { useState } from "react";

export const useFieldErrors = <Name extends string>() => {
  const [errors, setErrors] = useState<Partial<Record<Name, string>>>({});
  const check = (next: Partial<Record<Name, string | false | undefined>>) => {
    const found = Object.fromEntries(
      Object.entries(next).filter((entry): entry is [string, string] => Boolean(entry[1]))
    ) as Partial<Record<Name, string>>;
    setErrors(found);
    return Object.keys(found).length === 0;
  };
  const clear = (name: Name) =>
    setErrors((current) => (current[name] ? { ...current, [name]: undefined } : current));
  return { errors, check, clear };
};
