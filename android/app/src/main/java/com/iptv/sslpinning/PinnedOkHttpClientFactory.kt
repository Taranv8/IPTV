package com.iptv.sslpinning

import com.facebook.react.modules.network.OkHttpClientFactory
import com.facebook.react.modules.network.OkHttpClientProvider
import com.iptv.BuildConfig
import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

class PinnedOkHttpClientFactory : OkHttpClientFactory {

    companion object {

        @Volatile
        private var activeClient: OkHttpClient? = null

        fun updateClient(pinnedClient: OkHttpClient) {
            activeClient = OkHttpClientProvider.createClientBuilder()
                .certificatePinner(pinnedClient.certificatePinner)
                .connectTimeout(
                    pinnedClient.connectTimeoutMillis.toLong(),
                    TimeUnit.MILLISECONDS
                )
                .readTimeout(
                    pinnedClient.readTimeoutMillis.toLong(),
                    TimeUnit.MILLISECONDS
                )
                .writeTimeout(
                    pinnedClient.writeTimeoutMillis.toLong(),
                    TimeUnit.MILLISECONDS
                )
                .build()
        }

        private fun buildPrePinClient(): OkHttpClient {
            // React Native's Fresco image pipeline eagerly caches the client
            // before JS has loaded the Remote Config pins. Logo URLs are
            // supplied by channel data and may use any host, so keep this
            // client unrestricted. Requests created after pin setup use the
            // pinned activeClient below.
            return OkHttpClientProvider.createClientBuilder()
                .connectTimeout(15, TimeUnit.SECONDS)
                .readTimeout(20, TimeUnit.SECONDS)
                .writeTimeout(20, TimeUnit.SECONDS)
                .build()
        }
    }

    override fun createNewNetworkModuleClient(): OkHttpClient {
        // In Debug builds, use React Native's default client.
        if (BuildConfig.DEBUG) {
            return OkHttpClientProvider.createClientBuilder().build()
        }

        // In Release builds, use the pinned client if available.
        return activeClient ?: buildPrePinClient()
    }
}
