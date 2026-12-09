package bookrender

import (
	"os"
	"sync"
	"unsafe"

	"z-reader/backend/models"
)

const maxMemoizedMOBIBytes = 16 << 20

// One recent edition per engine. No file handles, decode dictionaries or rendered HTML.
type mobiSectionMemo struct {
	mu      sync.Mutex
	current *mobiMemoEntry
}

type mobiMemoEntry struct {
	bookID, contentHash string
	info                os.FileInfo
	mu                  sync.Mutex
	sections            *mobiSections
}

func (e *mobiMemoEntry) matches(book *models.Book, info os.FileInfo) bool {
	return e != nil && e.bookID == book.ID && e.contentHash == book.ContentHash &&
		e.info.Size() == info.Size() && e.info.ModTime().Equal(info.ModTime()) && os.SameFile(e.info, info)
}

func (m *mobiSectionMemo) read(book *models.Book, file *os.File, info os.FileInfo) (*mobiSections, error) {
	return m.load(book, info, func() (*mobiSections, error) {
		container, err := openMOBIContainer(file, info.Size())
		if err != nil {
			return nil, err
		}
		return container.decodeSections()
	})
}

func (m *mobiSectionMemo) load(
	book *models.Book, info os.FileInfo, decode func() (*mobiSections, error),
) (*mobiSections, error) {
	m.mu.Lock()
	entry := m.current
	if !entry.matches(book, info) {
		entry = &mobiMemoEntry{bookID: book.ID, contentHash: book.ContentHash, info: info}
		m.current = entry
	}
	m.mu.Unlock()

	// Coalesce cold reads of this edition without blocking a different book or a purge.
	entry.mu.Lock()
	defer entry.mu.Unlock()
	if entry.sections != nil {
		return entry.sections, nil
	}
	sections, err := decode()
	if err != nil {
		return nil, err
	}
	if sections.backingBytes() > maxMemoizedMOBIBytes {
		m.mu.Lock()
		if m.current == entry {
			m.current = nil
		}
		m.mu.Unlock()
	}
	// A detached entry is reachable only by requests already using it.
	entry.sections = sections
	return sections, nil
}

func (m *mobiSectionMemo) purge(bookID string) {
	m.mu.Lock()
	if bookID == "" || (m.current != nil && m.current.bookID == bookID) {
		m.current = nil
	}
	m.mu.Unlock()
}

func mobiSliceBytes[T any](s []T) int64 {
	var elem T
	return int64(cap(s)) * int64(unsafe.Sizeof(elem))
}

func mobiTOCBytes(items []ManifestTOCItem) int64 {
	total := mobiSliceBytes(items)
	for _, item := range items {
		total += int64(len(item.Label)+len(item.Href)+len(item.Anchor)) + mobiTOCBytes(item.Subitems)
	}
	return total
}

func (s *mobiSections) backingBytes() int64 {
	return int64(cap(s.rawText)) + mobiSliceBytes(s.mobi6Sections) + mobiSliceBytes(s.mobi6Filepos) +
		mobiSliceBytes(s.mobi6NCXTargets) + mobiTOCBytes(s.mobi6TOC) +
		mobiSliceBytes(s.kf8FDST) + mobiSliceBytes(s.kf8Frags) + mobiSliceBytes(s.kf8Secs) +
		mobiSliceBytes(s.kf8FIDs)
}
