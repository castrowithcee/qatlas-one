import { cache } from "react";
import { readTogether } from "@/lib/db";
import type { Actor } from "./actor";

/**
 * The actor that the layouts and components of one page read with, see readTogether. Only while it is rendered, never
 * for an action.
 */
export const pageReader = cache((actor: Actor) => readTogether(actor));
