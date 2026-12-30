.PHONY: setup doctor test-e2e docker-smoke
.PHONY: run build build-production deps clean dev dev-backend dev-frontend check check-gofmt check-backend check-scripts check-frontend check-release

run:
	FRONTEND_DIR="$${FRONTEND_DIR:-$(CURDIR)/frontend/dist}" ./z-reader

build:
	cd backend && go build -tags go_json -o ../z-reader .

build-production:
	cd frontend && npm run build
	$(MAKE) build

deps:
	cd backend && go mod tidy

clean:
	rm -f z-reader

dev:
	node scripts/dev.mjs

dev-backend:
	cd backend && go run .

dev-frontend:
	cd frontend && npm run dev

check: check-gofmt check-backend check-scripts check-frontend

check-gofmt:
	@unformatted="$$(find backend -name '*.go' -type f -exec gofmt -l {} +)"; \
	if [ -n "$$unformatted" ]; then \
		echo "The following Go files need gofmt:"; \
		echo "$$unformatted"; \
		exit 1; \
	fi

check-backend:
	cd backend && go test ./... && go vet ./...

check-scripts:
	node --test scripts/dev.test.mjs frontend/scripts/measure-tts-provider.test.mjs

check-frontend:
	cd frontend && npm run lint:strict && npm run test:unit && npm run build

check-release: check-gofmt check-scripts
	cd backend && go test -race ./... && go vet ./...
	cd backend && tmp="$$(mktemp)" && trap 'rm -f "$$tmp"' EXIT && \
		go test ./backup ./bookrender ./config ./handlers ./internal/epubzip ./internal/singleflight ./middleware ./services ./storage ./telemetry -coverprofile="$$tmp" && \
		go run ./cmd/check-coverage --profile "$$tmp" --baseline coverage-baseline.json
	cd frontend && npm run lint:strict && npm run test:coverage:check && npm run build && npm run test:js-budget

setup:
	cd backend && go mod download
	npm --prefix frontend ci

doctor:
	node scripts/doctor.mjs

test-e2e:
	npm --prefix frontend run test:e2e:ci -- --workers=1

docker-smoke:
	docker build -t z-reader:ci .
	bash docker/smoke-test.sh z-reader:ci
