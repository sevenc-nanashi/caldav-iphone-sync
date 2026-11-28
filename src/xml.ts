import { SaxesParser } from "saxes";
import { HttpError, xml } from "./common.js";

export const DAV = "DAV:";
export const CAL = "urn:ietf:params:xml:ns:caldav";
export const APPLE = "http://apple.com/ns/ical/";
export const CS = "http://calendarserver.org/ns/";
export interface Element {
  uri: string;
  name: string;
  attributes: Record<string, string>;
  children: Element[];
  text: string;
}
export const is = (element: Element, uri: string, name: string) =>
  element.uri === uri && element.name === name;
export const child = (element: Element, uri: string, name: string) =>
  element.children.find((node) => is(node, uri, name));
export const key = (element: Element) => `${element.uri}|${element.name}`;
export const tag = (element: Element, content = "") =>
  `<x:${element.name} xmlns:x="${xml(element.uri)}">${content}</x:${element.name}>`;

export function parseXml(text: string): Element {
  const parser = new SaxesParser({ xmlns: true });
  const stack: Element[] = [];
  let root: Element | undefined;
  let count = 0;
  parser.on("doctype", () => {
    throw new HttpError(400, "DOCTYPE is not allowed");
  });
  parser.on("opentag", (node) => {
    if (++count > 20000 || stack.length > 32) throw new HttpError(413, "XML is too complex");
    const element: Element = {
      uri: node.uri,
      name: node.local,
      attributes: {},
      children: [],
      text: "",
    };
    for (const attribute of Object.values(node.attributes)) {
      if (!attribute.uri) element.attributes[attribute.local] = attribute.value;
    }
    if (stack.length) stack[stack.length - 1]!.children.push(element);
    else root = element;
    stack.push(element);
  });
  const append = (text: string) => {
    if (stack.length) stack[stack.length - 1]!.text += text;
  };
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("closetag", () => {
    stack.pop();
  });
  try {
    parser.write(text).close();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "Invalid XML");
  }
  if (!root) throw new HttpError(400, "Missing XML document");
  return root;
}
