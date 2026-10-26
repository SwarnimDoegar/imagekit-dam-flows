FROM golang:1.25-alpine AS build
RUN go install github.com/stripe/smokescreen@latest

FROM alpine:3.22
COPY --from=build /go/bin/smokescreen /usr/local/bin/smokescreen
USER nobody
EXPOSE 4750
ENTRYPOINT ["smokescreen", "--listen-ip", "0.0.0.0", "--listen-port", "4750", "--additional-error-message-on-deny", "blocked by the flows egress proxy"]
