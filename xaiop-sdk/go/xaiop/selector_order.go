package xaiop

import (
	"reflect"
	"slices"
	"sort"
	"strconv"
)

// The full executor can keep wire key order for selector streams without
// changing the Go map representation or the order used by other consumers.
func (p *parser) writeObjectKey(obj map[string]any, key string, value any) {
	if p.objectOrder != nil {
		if old, exists := obj[key]; exists {
			p.forgetObjectOrder(old)
		} else {
			id := reflect.ValueOf(obj).Pointer()
			p.objectOrder[id] = append(p.objectOrder[id], key)
		}
	}
	obj[key] = value
}

func (p *parser) removeObjectKey(obj map[string]any, key string) {
	if p.objectOrder != nil {
		id := reflect.ValueOf(obj).Pointer()
		keys := p.objectOrder[id]
		if pos := slices.Index(keys, key); pos >= 0 {
			p.objectOrder[id] = slices.Delete(keys, pos, pos+1)
		}
	}
	delete(obj, key)
}

func (p *parser) renameObjectKey(obj map[string]any, oldName, newName string, value any) {
	if p.objectOrder != nil {
		keys := p.objectOrder[reflect.ValueOf(obj).Pointer()]
		if pos := slices.Index(keys, oldName); pos >= 0 {
			keys[pos] = newName
		}
	}
	delete(obj, oldName)
	obj[newName] = value
}

// Forget detached trees so their keys can be collected and their addresses
// cannot be mistaken for a new map if the allocator reuses the address.
func (p *parser) forgetObjectOrder(value any) {
	if p.objectOrder == nil {
		return
	}
	if obj, ok := value.(map[string]any); ok {
		delete(p.objectOrder, reflect.ValueOf(obj).Pointer())
		for _, child := range obj {
			p.forgetObjectOrder(child)
		}
	} else if array, ok := readArray(value); ok {
		for _, child := range array {
			p.forgetObjectOrder(child)
		}
	}
}

func (p *parser) cloneForCopy(value any) any {
	if p.objectOrder == nil {
		return cloneValue(value)
	}
	if obj, ok := value.(map[string]any); ok {
		copy := make(map[string]any, len(obj))
		for key, child := range obj {
			copy[key] = p.cloneForCopy(child)
		}
		if len(obj) > 0 {
			p.objectOrder[reflect.ValueOf(copy).Pointer()] = slices.Clone(p.objectOrder[reflect.ValueOf(obj).Pointer()])
		}
		return copy
	}
	if arr, ok := readArray(value); ok {
		copy := make([]any, len(arr))
		for index, child := range arr {
			copy[index] = p.cloneForCopy(child)
		}
		return copy
	}
	return value
}

func (p *parser) objectKeys(obj map[string]any) []string {
	if p.objectOrder == nil {
		return sortedMapKeys(obj)
	}
	keys := p.objectOrder[reflect.ValueOf(obj).Pointer()]
	var indexes []string
	for _, key := range keys {
		if selectorPropertyIndex(key) >= 0 {
			indexes = append(indexes, key)
		}
	}
	if len(indexes) == 0 {
		return keys
	}
	sort.Slice(indexes, func(a, b int) bool {
		return selectorPropertyIndex(indexes[a]) < selectorPropertyIndex(indexes[b])
	})
	for _, key := range keys {
		if selectorPropertyIndex(key) < 0 {
			indexes = append(indexes, key)
		}
	}
	return indexes
}

func selectorPropertyIndex(key string) int64 {
	if len(key) > 10 || !isIndexSelector(key) {
		return -1
	}
	n, err := strconv.ParseUint(key, 10, 32)
	if err != nil || n == 1<<32-1 {
		return -1
	}
	return int64(n)
}
