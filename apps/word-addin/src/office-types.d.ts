declare global {
  interface Window {
    Office?: {
      onReady: (callback?: (info: { host?: string; platform?: string }) => void) => Promise<{
        host?: string;
        platform?: string;
      }>;
      HostType?: { Word?: string };
      context?: {
        requirements?: {
          isSetSupported?: (name: string, minVersion?: string) => boolean;
        };
      };
    };
    Word?: {
      ChangeTrackingMode?: {
        off: string;
        trackAll: string;
        trackMineOnly: string;
      };
      InsertLocation: {
        replace: string;
        start: string;
        end: string;
        before: string;
        after: string;
      };
      run: <T>(batch: (context: WordRequestContext) => Promise<T>) => Promise<T>;
    };
  }
}

export interface WordRangeLike {
  text: string;
  load(properties: string | string[]): WordRangeLike;
  select(): void;
  expandTo?(targetRange: WordRangeLike): WordRangeLike;
  insertText(text: string, insertLocation: string): WordRangeLike;
  insertOoxml(ooxml: string, insertLocation: string): WordRangeLike;
  insertComment?(text: string): unknown;
  search(
    searchText: string,
    searchOptions?: { matchCase?: boolean; matchWholeWord?: boolean; ignorePunct?: boolean },
  ): WordRangeCollectionLike;
}

export interface WordRangeCollectionLike {
  items: WordRangeLike[];
  load(properties: string | string[]): WordRangeCollectionLike;
}

export interface WordParagraphCollectionLike {
  items: Array<{ text: string }>;
  load(properties: string | string[]): WordParagraphCollectionLike;
}

export interface WordBodyLike {
  text: string;
  paragraphs: WordParagraphCollectionLike;
  load(properties: string | string[]): WordBodyLike;
  search(
    searchText: string,
    searchOptions?: { matchCase?: boolean; matchWholeWord?: boolean; ignorePunct?: boolean },
  ): WordRangeCollectionLike;
}

export interface WordDocumentLike {
  body: WordBodyLike;
  changeTrackingMode: string;
  getSelection(): WordRangeLike;
  properties?: { title?: string; load(properties: string | string[]): unknown };
}

export interface WordRequestContext {
  document: WordDocumentLike;
  sync(): Promise<void>;
}

export {};
